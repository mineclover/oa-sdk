/**
 * Core specification, Zod schemas, DAG topological validator, and JSON Schema 2020-12 exporter
 * for `md-meta-procedure-blueprint/v1` (Slot-Filling & Multi-Transport Procedure Engine Core).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { PromptSetReferenceZodSchema } from './prompt-pack.js'

export interface RecipeFieldSpecLike {
  readonly path: string
  readonly writable?: boolean
}

export interface RecipeProseSlotLike {
  readonly id: string
  readonly labels: readonly string[]
  readonly writable?: boolean
}

export interface CompiledRecipeGuideLike {
  readonly frontmatterFields: readonly RecipeFieldSpecLike[]
  readonly sectionFields: readonly RecipeFieldSpecLike[]
  readonly proseSlots?: readonly RecipeProseSlotLike[]
}

export interface WorkspaceRecipeCatalogLike {
  readonly specOpsDir: string
  readonly recipesById: Readonly<Record<string, CompiledRecipeGuideLike>>
}

export const PROCEDURE_BLUEPRINT_FORMAT = 'md-meta-procedure-blueprint/v1' as const

export const AuthoringPlatformKindZodSchema = z.enum([
  'evidence-flow-graph',
  'spec-ops',
  'web-app',
  'narrative-novel',
  'character-bible',
  'writing-suite',
  'novel-studio',
  'meeting-engine',
  'video-workbench',
  'agent-catalog',
  'custom',
])

export type AuthoringPlatformKind = z.infer<typeof AuthoringPlatformKindZodSchema>

export const AuthoringPlatformAdapterSpecZodSchema = z.object({
  platformId: z.string().min(1).describe('Logical authoring platform identifier'),
  platformKind: AuthoringPlatformKindZodSchema.describe(
    'Platform archetype classifying domain recipes and exporters',
  ),
  docsSubdir: z.string().min(1).default('docs').describe('Relative directory containing MD+YAML docs'),
  profileRelPath: z
    .string()
    .min(1)
    .default('config/profile.json')
    .describe('Relative path to md-meta domain profile JSON'),
  schemasRelPath: z
    .string()
    .min(1)
    .default('schemas')
    .describe('Relative directory containing compiled recipe JSON schemas'),
  authoringMode: z
    .enum(['form-and-prose', 'llm-guided', 'hybrid'])
    .default('hybrid')
    .describe('Whether slots are intended for manual UI filling, AI filling, or both'),
  exportTargets: z
    .array(z.string().min(1))
    .default([])
    .describe('Optional downstream exporters/verifiers invoked after procedure completion'),
})

export type AuthoringPlatformAdapterSpec = z.infer<typeof AuthoringPlatformAdapterSpecZodSchema>

export const StageRequiredSlotsSpecZodSchema = z.object({
  frontmatterPaths: z
    .array(z.string().min(1))
    .default([])
    .describe('Frontmatter YAML dot-paths required for entities in this stage'),
  sectionPaths: z
    .array(z.string().min(1))
    .default([])
    .describe('Section YAML dot-paths required for entities in this stage'),
  proseSlots: z
    .array(z.string().min(1))
    .default([])
    .describe('Prose heading/slot IDs required for entities in this stage'),
})

export type StageRequiredSlotsSpec = z.infer<typeof StageRequiredSlotsSpecZodSchema>

export const StageContextSliceSpecZodSchema = z.object({
  includeUpstreamEntities: z
    .boolean()
    .default(true)
    .describe('Include completed entities from topological ancestor stages'),
  includeSchemaSummary: z
    .boolean()
    .default(true)
    .describe('Include compiled recipe field/slot contracts in stage prompts'),
  maxUpstreamEntities: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(24)
    .describe('Bounded cap on upstream entity summaries injected into context'),
  upstreamFieldPaths: z
    .array(z.string().min(1))
    .default(['identity', 'status', 'title', 'nodeKind', 'edgeKind', 'fromNode', 'toNode'])
    .describe('Projected YAML fields shown for upstream entities to keep prompts compact'),
})

export type StageContextSliceSpec = z.infer<typeof StageContextSliceSpecZodSchema>

export const StageConditionSpecZodSchema = z.object({
  skipIfZeroOpenSlots: z
    .boolean()
    .default(false)
    .describe('When true, Mastra .branch() skips this stage cleanly if zero open slots remain'),
  onlyWhenTagPresent: z
    .string()
    .min(1)
    .optional()
    .describe('Optional runtime tag gate matched via Mastra .branch()'),
})

export type StageConditionSpec = z.infer<typeof StageConditionSpecZodSchema>

export const StageKindZodSchema = z.enum([
  'slot-fill',
  'pm-dispatch-eval',
  'cli-json-step',
  'mcp-agent-step',
  'md-hitl-ledger',
  'agent-delegate',
])

export type StageKind = z.infer<typeof StageKindZodSchema>

export const CliStageSpecZodSchema = z.object({
  binary: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  pinnedMode: z.boolean().default(true),
  failOnHeld: z.boolean().default(true),
})

export type CliStageSpec = z.infer<typeof CliStageSpecZodSchema>

export const McpStageSpecZodSchema = z.object({
  server: z.string().min(1),
  toolName: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
  cwd: z.string().optional(),
})

export type McpStageSpec = z.infer<typeof McpStageSpecZodSchema>

export const PmStageSpecZodSchema = z.object({
  domain: z.string().min(1),
  inputTemplate: z.record(z.string(), z.unknown()).default({}),
})

export type PmStageSpec = z.infer<typeof PmStageSpecZodSchema>

export const LedgerHitlStageSpecZodSchema = z.object({
  ledgerDir: z.string().min(1),
  feedbackFileName: z.string().min(1).default('05-feedback-queue.md'),
  verifyWithMdMetaCore: z.boolean().default(true),
  profilePath: z.string().optional(),
})

export type LedgerHitlStageSpec = z.infer<typeof LedgerHitlStageSpecZodSchema>

export const AgentDelegateStageSpecZodSchema = z.object({
  agentId: z.string().min(1),
  protocol: z.enum(['mastra-local', 'acp-v2', 'mcp-agent']).default('mastra-local'),
  sessionMode: z.enum(['ephemeral', 'persistent']).default('ephemeral'),
  workspacePolicy: z
    .enum(['read-only', 'isolated-write', 'workspace-write'])
    .default('read-only'),
  inputTemplate: z.record(z.string(), z.unknown()).default({}),
  validationGates: z.array(z.string().min(1)).default([]),
  timeoutMs: z.number().int().min(1000).max(3_600_000).optional(),
})

export type AgentDelegateStageSpec = z.infer<typeof AgentDelegateStageSpecZodSchema>

export const ProcedureStageSpecZodSchema = z.object({
  id: z.string().min(1).describe('Unique stage identifier within the blueprint'),
  stageKind: StageKindZodSchema.optional().describe(
    'Execution transport adapter for this DAG node (defaults to slot-fill)',
  ),
  title: z.string().min(1).describe('Human-readable stage title'),
  description: z.string().min(1).describe('What entities and blank slots this stage completes'),
  order: z.number().int().min(1).describe('Display sort hint alongside topological ordering'),
  dependsOn: z
    .array(z.string().min(1))
    .default([])
    .describe('Upstream stage IDs that must pass before this stage runs'),
  targetRecipes: z
    .array(z.string().min(1))
    .default([])
    .describe('Recipe IDs governed by this procedure stage (required for slot-fill stages)'),
  requiredSlots: StageRequiredSlotsSpecZodSchema.default({
    frontmatterPaths: [],
    sectionPaths: [],
    proseSlots: [],
  }),
  contextSlice: StageContextSliceSpecZodSchema.default({
    includeUpstreamEntities: true,
    includeSchemaSummary: true,
    maxUpstreamEntities: 24,
    upstreamFieldPaths: ['identity', 'status', 'title', 'nodeKind', 'edgeKind', 'fromNode', 'toNode'],
  }),
  approvalGate: z
    .enum(['auto', 'hitl'])
    .default('auto')
    .describe('Whether stage completion suspends for human approval before finalization'),
  qualityTier: z
    .enum(['cost-first', 'balanced', 'high-quality'])
    .default('cost-first')
    .describe('Model tier routing preference for automated slot-filling'),
  maxEscalationAttempts: z
    .number()
    .int()
    .min(1)
    .max(4)
    .default(2)
    .describe('Maximum loop attempts inside .dountil() before stopping or escalating'),
  instructions: z
    .string()
    .optional()
    .describe('Stage-specific authoring instructions injected for slot-filling agents or UI tooltips'),
  promptRef: PromptSetReferenceZodSchema.optional().describe(
    'Shared PromptPack/template reference overriding blueprint defaultPromptRef for this stage',
  ),
  condition: StageConditionSpecZodSchema.optional().describe(
    'Optional conditional branch specification compiled into Mastra .branch()',
  ),
  cliSpec: CliStageSpecZodSchema.optional(),
  mcpSpec: McpStageSpecZodSchema.optional(),
  pmSpec: PmStageSpecZodSchema.optional(),
  ledgerHitlSpec: LedgerHitlStageSpecZodSchema.optional(),
  agentDelegateSpec: AgentDelegateStageSpecZodSchema.optional(),
})

export type ProcedureStageSpec = z.infer<typeof ProcedureStageSpecZodSchema>

export const ProcedureBlueprintZodSchema = z.object({
  format: z.literal(PROCEDURE_BLUEPRINT_FORMAT),
  id: z.string().min(1).describe('Unique blueprint identifier'),
  version: z.string().min(1).describe('Semantic version string of the blueprint'),
  title: z.string().min(1).describe('Human-readable procedure title'),
  description: z.string().min(1).describe('Purpose and lifecycle scope of the procedure'),
  platform: AuthoringPlatformAdapterSpecZodSchema,
  defaultGateProfile: z
    .string()
    .min(1)
    .optional()
    .describe('Optional consumer profile passed to missing-link / meta check gates'),
  promptPackId: z
    .string()
    .min(1)
    .optional()
    .describe('Default PromptPack ID resolved across all stages in this blueprint'),
  defaultPromptRef: PromptSetReferenceZodSchema.optional().describe(
    'Default PromptPack template reference inherited by stages without an explicit promptRef',
  ),
  stages: z.array(ProcedureStageSpecZodSchema).min(1),
  metadata: z.record(z.string(), z.string()).optional(),
})

export type ProcedureBlueprint = z.infer<typeof ProcedureBlueprintZodSchema>

export const OpenSlotReasonZodSchema = z.enum([
  'missing',
  'placeholder',
  'uncollected',
  'broken-ref',
  'schema-mismatch',
])

export type OpenSlotReason = z.infer<typeof OpenSlotReasonZodSchema>

export const CandidateTargetZodSchema = z.object({
  id: z.string().min(1),
  recipeId: z.string().min(1),
  title: z.string().optional(),
  filePath: z.string().optional(),
})

export type CandidateTarget = z.infer<typeof CandidateTargetZodSchema>

export const OpenSlotZodSchema = z.object({
  slotKey: z.string().min(1),
  entityId: z.string().min(1),
  recipeId: z.string().min(1),
  filePath: z.string().min(1),
  headingPath: z.string().optional(),
  kind: z.enum(['frontmatter', 'section', 'prose']),
  pathOrSlotId: z.string().min(1),
  labels: z.array(z.string().min(1)).optional(),
  valueType: z.string().min(1),
  required: z.boolean(),
  writable: z.boolean(),
  reason: OpenSlotReasonZodSchema,
  currentValueSummary: z.string().optional(),
  enumValues: z.array(z.string()).optional(),
  candidateTargets: z.array(CandidateTargetZodSchema).optional(),
  hint: z.string().optional(),
})

export type OpenSlot = z.infer<typeof OpenSlotZodSchema>

export const SlotScalarOrStringArrayZodSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
])

export type SlotScalarOrStringArray = z.infer<typeof SlotScalarOrStringArrayZodSchema>

export const SlotKeyValuePatchZodSchema = z.object({
  path: z.string().min(1),
  value: SlotScalarOrStringArrayZodSchema,
})

export const ProseSlotPatchZodSchema = z.object({
  headingOrSlotId: z.string().min(1),
  content: z.string().min(1),
  mode: z.enum(['replace', 'append']).default('replace'),
})

export const SlotFillPatchProposalZodSchema = z.object({
  entityId: z.string().min(1),
  recipeId: z.string().optional(),
  frontmatterSets: z.array(SlotKeyValuePatchZodSchema).default([]),
  sectionSets: z.array(SlotKeyValuePatchZodSchema).default([]),
  proseUpdates: z.array(ProseSlotPatchZodSchema).default([]),
  rationale: z.string().optional(),
})

export type SlotFillPatchProposal = z.infer<typeof SlotFillPatchProposalZodSchema>

export const SlotFillBatchProposalZodSchema = z.object({
  stageId: z.string().min(1),
  proposals: z.array(SlotFillPatchProposalZodSchema).min(1),
  summary: z.string().optional(),
})

export type SlotFillBatchProposal = z.infer<typeof SlotFillBatchProposalZodSchema>

export interface BlueprintValidationDiagnostic {
  readonly severity: 'error' | 'warning'
  readonly code:
    | 'SCHEMA_INVALID'
    | 'DUPLICATE_STAGE_ID'
    | 'UNKNOWN_DEPENDENCY'
    | 'DEPENDENCY_CYCLE'
    | 'MISSING_TARGET_RECIPES'
    | 'MISSING_TRANSPORT_SPEC'
    | 'CONF_NAMESPACE_COLLISION'
    | 'UNKNOWN_RECIPE'
    | 'UNKNOWN_SLOT_PATH'
    | 'READONLY_SLOT_REQUIRED'
  readonly stageId?: string
  readonly message: string
}

export interface BlueprintValidationResult {
  readonly valid: boolean
  readonly sortedStageIds: readonly string[]
  readonly topologicalStrata: readonly (readonly string[])[]
  readonly cycleStageIds: readonly string[]
  readonly diagnostics: readonly BlueprintValidationDiagnostic[]
  readonly blueprint?: ProcedureBlueprint
}

function findFieldSpec(
  recipe: CompiledRecipeGuideLike,
  source: 'frontmatter' | 'section',
  fieldPath: string,
) {
  const fields = source === 'frontmatter' ? recipe.frontmatterFields : recipe.sectionFields
  return fields.find((field) => field.path === fieldPath)
}

/**
 * Validates a `ProcedureBlueprint` structurally, verifies stage DAG acyclicity via Kahn's
 * topological sort, and optionally checks recipe IDs and required slot paths against a workspace catalog.
 */
export function validateProcedureBlueprint(
  input: unknown,
  catalog?: WorkspaceRecipeCatalogLike,
): BlueprintValidationResult {
  const parsed = ProcedureBlueprintZodSchema.safeParse(input)
  if (!parsed.success) {
    const diagnostics: BlueprintValidationDiagnostic[] = parsed.error.issues.map((issue) => ({
      severity: 'error',
      code: 'SCHEMA_INVALID',
      message: `${issue.path.join('.') || '<root>'}: ${issue.message}`,
    }))
    return {
      valid: false,
      sortedStageIds: [],
      topologicalStrata: [],
      cycleStageIds: [],
      diagnostics,
    }
  }

  const blueprint = parsed.data
  const diagnostics: BlueprintValidationDiagnostic[] = []
  const stageById = new Map<string, ProcedureStageSpec>()

  for (const stage of blueprint.stages) {
    if (stageById.has(stage.id)) {
      diagnostics.push({
        severity: 'error',
        code: 'DUPLICATE_STAGE_ID',
        stageId: stage.id,
        message: `Duplicate stage ID '${stage.id}' in blueprint '${blueprint.id}'.`,
      })
    } else {
      stageById.set(stage.id, stage)
    }
  }

  // Build DAG adjacency and in-degree maps using unique stage declarations
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const stage of stageById.values()) {
    inDegree.set(stage.id, 0)
    dependents.set(stage.id, [])
  }

  for (const stage of stageById.values()) {
    const seenDeps = new Set<string>()
    for (const depId of stage.dependsOn) {
      if (!stageById.has(depId)) {
        diagnostics.push({
          severity: 'error',
          code: 'UNKNOWN_DEPENDENCY',
          stageId: stage.id,
          message: `Stage '${stage.id}' depends on unknown stage '${depId}'.`,
        })
        continue
      }
      if (depId === stage.id) {
        diagnostics.push({
          severity: 'error',
          code: 'DEPENDENCY_CYCLE',
          stageId: stage.id,
          message: `Stage '${stage.id}' cannot depend on itself.`,
        })
        continue
      }
      if (!seenDeps.has(depId)) {
        seenDeps.add(depId)
        inDegree.set(stage.id, (inDegree.get(stage.id) ?? 0) + 1)
        dependents.get(depId)!.push(stage.id)
      }
    }
  }

  // Kahn's wave/level topological sort producing parallelizable strata + flat order
  let frontier = Array.from(stageById.values())
    .filter((stage) => (inDegree.get(stage.id) ?? 0) === 0)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))

  const sortedStageIds: string[] = []
  const topologicalStrata: string[][] = []
  while (frontier.length > 0) {
    const stratumIds = frontier.map((s) => s.id)
    topologicalStrata.push(stratumIds)
    const nextWave: ProcedureStageSpec[] = []
    for (const current of frontier) {
      sortedStageIds.push(current.id)
      for (const nextId of dependents.get(current.id) ?? []) {
        const nextDegree = (inDegree.get(nextId) ?? 0) - 1
        inDegree.set(nextId, nextDegree)
        if (nextDegree === 0) {
          nextWave.push(stageById.get(nextId)!)
        }
      }
    }
    frontier = nextWave.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }

  const cycleStageIds = Array.from(stageById.keys()).filter((id) => !sortedStageIds.includes(id))
  if (cycleStageIds.length > 0) {
    diagnostics.push({
      severity: 'error',
      code: 'DEPENDENCY_CYCLE',
      ...(cycleStageIds[0] ? { stageId: cycleStageIds[0] } : {}),
      message: `Dependency cycle detected involving stage(s): ${cycleStageIds.join(', ')}.`,
    })
  }

  // Per-stage stageKind completeness & global CONF- namespace isolation guard
  const allTargetRecipes: string[] = []
  for (const stage of blueprint.stages) {
    allTargetRecipes.push(...stage.targetRecipes)
    const kind = stage.stageKind ?? 'slot-fill'
    if (kind === 'slot-fill' && stage.targetRecipes.length === 0) {
      diagnostics.push({
        severity: 'error',
        code: 'MISSING_TARGET_RECIPES',
        stageId: stage.id,
        message: `Stage '${stage.id}' has stageKind='slot-fill' but declares empty targetRecipes.`,
      })
    } else if (kind === 'cli-json-step' && !stage.cliSpec) {
      diagnostics.push({
        severity: 'error',
        code: 'MISSING_TRANSPORT_SPEC',
        stageId: stage.id,
        message: `Stage '${stage.id}' has stageKind='cli-json-step' without cliSpec.`,
      })
    } else if (kind === 'mcp-agent-step' && !stage.mcpSpec) {
      diagnostics.push({
        severity: 'error',
        code: 'MISSING_TRANSPORT_SPEC',
        stageId: stage.id,
        message: `Stage '${stage.id}' has stageKind='mcp-agent-step' without mcpSpec.`,
      })
    } else if (kind === 'pm-dispatch-eval' && !stage.pmSpec) {
      diagnostics.push({
        severity: 'error',
        code: 'MISSING_TRANSPORT_SPEC',
        stageId: stage.id,
        message: `Stage '${stage.id}' has stageKind='pm-dispatch-eval' without pmSpec.`,
      })
    } else if (kind === 'md-hitl-ledger' && !stage.ledgerHitlSpec) {
      diagnostics.push({
        severity: 'error',
        code: 'MISSING_TRANSPORT_SPEC',
        stageId: stage.id,
        message: `Stage '${stage.id}' has stageKind='md-hitl-ledger' without ledgerHitlSpec.`,
      })
    } else if (kind === 'agent-delegate' && !stage.agentDelegateSpec) {
      diagnostics.push({
        severity: 'error',
        code: 'MISSING_TRANSPORT_SPEC',
        stageId: stage.id,
        message: `Stage '${stage.id}' has stageKind='agent-delegate' without agentDelegateSpec.`,
      })
    }
  }

  const hasPmRecipe = allTargetRecipes.some((r) => r.startsWith('pm-'))
  const hasMeetingRecipe = allTargetRecipes.some((r) => r.startsWith('meeting-'))
  if (hasPmRecipe && hasMeetingRecipe) {
    diagnostics.push({
      severity: 'error',
      code: 'CONF_NAMESPACE_COLLISION',
      message:
        'CONF- namespace collision risk: PM contracts (`pm-*`, `CONF-ART-*`) and Meeting ledgers (`meeting-*`, `CONF-01`) must NOT share a single physical workspace blueprint.',
    })
  }

  // Optional catalog validation
  if (catalog) {
    for (const stage of blueprint.stages) {
      const validRecipes: CompiledRecipeGuideLike[] = []
      for (const recipeId of stage.targetRecipes) {
        const recipe = catalog.recipesById[recipeId]
        if (!recipe) {
          diagnostics.push({
            severity: 'error',
            code: 'UNKNOWN_RECIPE',
            stageId: stage.id,
            message: `Stage '${stage.id}' references unknown recipe '${recipeId}' not found in '${catalog.specOpsDir}'.`,
          })
        } else {
          validRecipes.push(recipe)
        }
      }

      if (validRecipes.length > 0) {
        for (const fmPath of stage.requiredSlots.frontmatterPaths) {
          const matches = validRecipes.map((r) => findFieldSpec(r, 'frontmatter', fmPath)).filter(Boolean)
          if (matches.length === 0) {
            diagnostics.push({
              severity: 'warning',
              code: 'UNKNOWN_SLOT_PATH',
              stageId: stage.id,
              message: `Stage '${stage.id}' lists frontmatterPath '${fmPath}' not declared in recipes [${stage.targetRecipes.join(', ')}].`,
            })
          } else if (matches.every((m) => m?.writable === false)) {
            diagnostics.push({
              severity: 'warning',
              code: 'READONLY_SLOT_REQUIRED',
              stageId: stage.id,
              message: `Stage '${stage.id}' requires frontmatterPath '${fmPath}', which is marked writable=false.`,
            })
          }
        }

        for (const secPath of stage.requiredSlots.sectionPaths) {
          const matches = validRecipes.map((r) => findFieldSpec(r, 'section', secPath)).filter(Boolean)
          if (matches.length === 0) {
            diagnostics.push({
              severity: 'warning',
              code: 'UNKNOWN_SLOT_PATH',
              stageId: stage.id,
              message: `Stage '${stage.id}' lists sectionPath '${secPath}' not declared in recipes [${stage.targetRecipes.join(', ')}].`,
            })
          } else if (matches.every((m) => m?.writable === false)) {
            diagnostics.push({
              severity: 'warning',
              code: 'READONLY_SLOT_REQUIRED',
              stageId: stage.id,
              message: `Stage '${stage.id}' requires sectionPath '${secPath}', which is marked writable=false.`,
            })
          }
        }

        for (const slotId of stage.requiredSlots.proseSlots) {
          const matches = validRecipes
            .map((r) => (r.proseSlots ?? []).find((s) => s.id === slotId || s.labels.includes(slotId)))
            .filter(Boolean)
          if (matches.length === 0) {
            diagnostics.push({
              severity: 'warning',
              code: 'UNKNOWN_SLOT_PATH',
              stageId: stage.id,
              message: `Stage '${stage.id}' lists proseSlot '${slotId}' not declared in recipes [${stage.targetRecipes.join(', ')}].`,
            })
          } else if (matches.every((m) => m?.writable === false)) {
            diagnostics.push({
              severity: 'warning',
              code: 'READONLY_SLOT_REQUIRED',
              stageId: stage.id,
              message: `Stage '${stage.id}' requires proseSlot '${slotId}', which is marked writable=false.`,
            })
          }
        }
      }
    }
  }

  const hasError = diagnostics.some((d) => d.severity === 'error')
  return {
    valid: !hasError,
    sortedStageIds,
    topologicalStrata,
    cycleStageIds,
    diagnostics,
    blueprint,
  }
}

/**
 * Computes deterministic Kahn topological strata (`string[][]`) for a `ProcedureBlueprint`
 * so sibling independent stages can execute in parallel via Mastra `.parallel()`.
 */
export function computeTopologicalStrata(
  blueprint: ProcedureBlueprint,
): readonly (readonly string[])[] {
  const result = validateProcedureBlueprint(blueprint)
  if (!result.valid) {
    const errors = result.diagnostics
      .filter((d) => d.severity === 'error')
      .map((d) => d.message)
      .join('; ')
    throw new Error(`Cannot compute topological strata for invalid blueprint '${blueprint.id}': ${errors}`)
  }
  return result.topologicalStrata
}

/**
 * Exports the canonical JSON Schema (draft-2020-12) for `md-meta-procedure-blueprint/v1`
 * from Zod v4 SSOT (`z.toJSONSchema`), suitable for saving to `schemas/procedure-blueprint.v1.schema.json`.
 */
export function exportProcedureBlueprintJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(ProcedureBlueprintZodSchema, {
    target: 'draft-2020-12',
  }) as Record<string, unknown>
  return {
    $id: 'https://oa-sdk.local/schemas/md-meta-procedure-blueprint.v1.schema.json',
    title: 'md-meta-procedure-blueprint/v1',
    description:
      'Canonical DAG Procedure Blueprint contract mapping authoring platforms onto md-meta slot-filling stages.',
    ...schema,
  }
}

const RawBlueprintJsonZodSchema = z.unknown()

export function loadProcedureBlueprint(filePath: string): ProcedureBlueprint {
  const absPath = resolve(filePath)
  return ProcedureBlueprintZodSchema.parse(JSON.parse(readFileSync(absPath, 'utf8')))
}

export interface DiscoveredBlueprintEntry {
  readonly filePath: string
  readonly blueprint: ProcedureBlueprint
  readonly validation: BlueprintValidationResult
}

/**
 * Discovers `*.procedure.json` files inside `<workspaceDir>/blueprints/`.
 */
export function discoverWorkspaceBlueprints(
  workspaceDir: string,
  catalog?: WorkspaceRecipeCatalogLike,
): readonly DiscoveredBlueprintEntry[] {
  const blueprintsDir = join(workspaceDir, 'blueprints')
  if (!existsSync(blueprintsDir)) {
    return []
  }

  const files = readdirSync(blueprintsDir)
    .filter((name) => name.endsWith('.procedure.json'))
    .sort()

  return files.map((fileName) => {
    const filePath = join(blueprintsDir, fileName)
    const raw = RawBlueprintJsonZodSchema.parse(JSON.parse(readFileSync(filePath, 'utf8')))
    const validation = validateProcedureBlueprint(raw, catalog)
    if (!validation.blueprint) {
      throw new Error(
        `Invalid blueprint '${filePath}': ${validation.diagnostics.map((d) => d.message).join('; ')}`,
      )
    }
    return {
      filePath,
      blueprint: validation.blueprint,
      validation,
    }
  })
}
