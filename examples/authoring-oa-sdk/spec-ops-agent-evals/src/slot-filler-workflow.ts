/**
 * Pure Mastra (`stateSchema` + `RequestContext` + `.then()` + `.dountil()` + `suspend/resume`)
 * & Vercel AI SDK v7 (`ModelMessage[]` + `Output.object`) Slot-Filling Engine
 * backed by `PromptPackRegistry` (`md-meta-prompt-pack/v1`) and `MetaPlatformAdapter`.
 *
 * Zero `@langchain/*` imports and zero process-memory execution sidecar Maps.
 */

import { randomUUID } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { Mastra } from '@mastra/core'
import { RequestContext } from '@mastra/core/request-context'
import { InMemoryStore } from '@mastra/core/storage'
import { createStep, createWorkflow } from '@mastra/core/workflows'
import { generateText, type ModelMessage, Output } from 'ai'
import { z } from 'zod'
import { type AuthorAgentUsage, stageIsolatedWorkspace } from '../../spec-ops/authoring-bench.js'
import {
  type AuthoringQualityMode,
  clampReasoningEffortForModel,
  type ModelRoutingStep,
  type ReasoningEffortLevel,
  resolveModelLadder,
} from './model-routing.js'
import {
  createVercelOpenAiModel,
  extractAiSdkUsage,
} from './aisdk-runner.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import {
  createNoopLangfuseTelemetry,
  type LangfuseTelemetrySession,
} from './langfuse-telemetry.js'
import {
  defaultMetaPlatformAdapter,
  type MetaPlatformAdapter,
  type MetaWorkspaceScope,
} from './meta-platform-adapter.js'
import { formatMissingLinkRemediationFeedback } from './missing-link-gate.js'
import {
  type EntitySlotSnapshot,
  scanWorkspaceOpenSlots,
  sliceUpstreamContext,
  type UpstreamContextSlice,
  type WorkspaceSlotScanReport,
} from './open-slot-scanner.js'
import {
  type BlueprintValidationResult,
  discoverWorkspaceBlueprints,
  loadProcedureBlueprint,
  type OpenSlot,
  type ProcedureBlueprint,
  type ProcedureStageSpec,
  type SlotFillBatchProposal,
  SlotFillBatchProposalZodSchema,
  type SlotFillPatchProposal,
  SlotFillPatchProposalZodSchema,
  type SlotScalarOrStringArray,
  validateProcedureBlueprint,
} from './procedure-blueprint.js'
import {
  createDefaultPromptPackRegistry,
  type PromptPackRegistry,
  type PromptSetReference,
} from './prompt-pack.js'
import {
  DEFAULT_SPEC_OPS_DIR,
  inspectWorkspaceRecipes,
  type WorkspaceRecipeCatalog,
} from './recipe-studio.js'
import { createWorkspaceDirMap } from './workspace-registry.js'
import type { StudioWorkspaceId } from './workspace-registry.js'

export class AxisAOwnershipError extends Error {
  constructor(
    public readonly entityId: string,
    public readonly fieldPath: string,
    message?: string,
  ) {
    super(
      message ??
        `Axis A ownership violation for '${entityId}': section field '${fieldPath}' is owned by collectHeadings (to: '${fieldPath}') and must be filled via proseUpdates / meta prose.`,
    )
    this.name = 'AxisAOwnershipError'
  }
}

export interface ApplySlotFillResult {
  readonly ok: boolean
  readonly entityId: string
  readonly dryRun: boolean
  readonly appliedSetCount: number
  readonly appliedProseCount: number
  readonly touchedFiles: readonly string[]
  readonly errors: readonly string[]
}

function serializeCliScalarOrArray(value: SlotScalarOrStringArray): string {
  if (Array.isArray(value)) {
    return JSON.stringify(value)
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return String(value)
  }
  return value
}

export function extractTouchedFilesFromEnvelope(data: unknown): string[] {
  if (!data || typeof data !== 'object') return []
  const record = data as Record<string, unknown>
  const files = new Set<string>()
  const arrays = [record.results, record.patches, record.items, record.changes]
  for (const maybeArr of arrays) {
    if (!Array.isArray(maybeArr)) continue
    for (const entry of maybeArr) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as { filePath?: unknown }).filePath === 'string'
      ) {
        files.add((entry as { filePath: string }).filePath)
      }
    }
  }
  if (Array.isArray(record.changedFiles)) {
    for (const f of record.changedFiles) {
      if (typeof f === 'string') files.add(f)
    }
  }
  return Array.from(files)
}

/**
 * Applies a single entity's `SlotFillPatchProposal` non-destructively via
 * `MetaPlatformAdapter` (`set` + `prose`), enforcing Axis A ownership.
 */
export function applySlotFillProposal(params: {
  readonly workspaceDir: string
  readonly blueprint?: ProcedureBlueprint
  readonly proposal: SlotFillPatchProposal
  readonly dryRun?: boolean
  readonly entitySnapshot?: EntitySlotSnapshot
  readonly headingOwnedPaths?: readonly string[]
  readonly adapter?: MetaPlatformAdapter
}): ApplySlotFillResult {
  const { workspaceDir, blueprint, proposal } = params
  const adapter = params.adapter ?? defaultMetaPlatformAdapter
  const dryRun = params.dryRun === true

  const docsSubdir = blueprint?.platform.docsSubdir ?? 'docs'
  const schemasRelPath = blueprint?.platform.schemasRelPath ?? 'schemas'
  const profileRelPath = blueprint?.platform.profileRelPath ?? 'config/profile.json'
  const scope: MetaWorkspaceScope = {
    workspaceDir,
    docsSubdir,
    schemasRelPath,
    profileRelPath,
  }

  const headingOwned = new Set<string>(
    params.headingOwnedPaths ?? params.entitySnapshot?.headingOwnedPaths ?? [],
  )

  for (const patch of proposal.sectionSets) {
    if (headingOwned.has(patch.path)) {
      throw new AxisAOwnershipError(proposal.entityId, patch.path)
    }
  }

  const touchedFiles = new Set<string>()
  if (params.entitySnapshot?.filePath && !dryRun) {
    touchedFiles.add(
      params.entitySnapshot.filePath.startsWith(`${docsSubdir}/`)
        ? params.entitySnapshot.filePath
        : `${docsSubdir}/${params.entitySnapshot.filePath}`,
    )
  }

  const errors: string[] = []
  let appliedSetCount = 0
  let appliedProseCount = 0

  const combinedSets = [...proposal.frontmatterSets, ...proposal.sectionSets]
  if (combinedSets.length > 0) {
    const res = adapter.set({
      scope,
      entityId: proposal.entityId,
      sets: combinedSets.map((item) => `${item.path}=${serializeCliScalarOrArray(item.value)}`),
      createMissingKey: true,
      dryRun,
      noVerify: true,
      noRecord: true,
    })
    if (!res.ok) {
      errors.push(
        `meta set failed for '${proposal.entityId}': ${res.errorMessage ?? res.stderr}`,
      )
    } else {
      appliedSetCount = combinedSets.length
      for (const file of extractTouchedFilesFromEnvelope(res.data)) {
        const clean = file.startsWith(`${docsSubdir}/`) ? file : `${docsSubdir}/${file}`
        touchedFiles.add(clean)
      }
    }
  }

  for (const prose of proposal.proseUpdates) {
    const res = adapter.prose({
      scope,
      entityId: proposal.entityId,
      headingOrSlotId: prose.headingOrSlotId,
      content: prose.content,
      mode: prose.mode,
      createMissingHeading: true,
      dryRun,
      noVerify: true,
      noRecord: true,
    })
    if (!res.ok) {
      errors.push(
        `meta prose (${prose.headingOrSlotId}) failed for '${proposal.entityId}': ${res.errorMessage ?? res.stderr}`,
      )
    } else {
      appliedProseCount += 1
      for (const file of extractTouchedFilesFromEnvelope(res.data)) {
        const clean = file.startsWith(`${docsSubdir}/`) ? file : `${docsSubdir}/${file}`
        touchedFiles.add(clean)
      }
    }
  }

  return {
    ok: errors.length === 0,
    entityId: proposal.entityId,
    dryRun,
    appliedSetCount,
    appliedProseCount,
    touchedFiles: Array.from(touchedFiles).sort(),
    errors,
  }
}

export interface CompiledSlotFillPrompt {
  readonly system: string
  readonly messages: readonly ModelMessage[]
  readonly packId: string
  readonly packVersion: string
  readonly templateId: string
  readonly appliedFragmentIds: readonly string[]
  readonly langfusePromptName?: string
}

/**
 * Compiles pure AI SDK v7 `system` + `ModelMessage[]` from `PromptPackRegistry`
 * (`stage.promptRef ?? blueprint.defaultPromptRef ?? core-md-meta-pack/slot-fill-patch`).
 */
export function buildSlotFillPromptMessages(params: {
  readonly blueprint: ProcedureBlueprint
  readonly stage: ProcedureStageSpec
  readonly upstreamContext: UpstreamContextSlice
  readonly targetEntities: readonly EntitySlotSnapshot[]
  readonly remediationFeedback?: string
  readonly attempt: number
  readonly workspaceDir?: string
  readonly promptRegistry?: PromptPackRegistry
}): CompiledSlotFillPrompt {
  const { blueprint, stage, upstreamContext, targetEntities, remediationFeedback, attempt } = params

  const registry = params.promptRegistry ?? createDefaultPromptPackRegistry(params.workspaceDir)
  const baseRef: PromptSetReference = stage.promptRef ??
    blueprint.defaultPromptRef ?? {
      packId: blueprint.promptPackId ?? 'core-md-meta-pack',
      templateId: 'slot-fill-patch',
    }

  const extraInline = [
    `Blueprint: "${blueprint.id}" (${blueprint.title}) | Stage "${stage.id}" (${stage.title}).`,
    stage.instructions ? `Stage Instructions: ${stage.instructions}` : undefined,
    baseRef.inlineAppend,
  ]
    .filter(Boolean)
    .join('\n')

  const schemaBlock = upstreamContext.stageSchemas
    .map((schema) => {
      const fieldLines = schema.fields.map(
        (f) =>
          `    - [${f.source}] ${f.path}: ${f.valueType}${f.required ? ' (required)' : ''}${
            f.enumValues ? ` enum=${JSON.stringify(f.enumValues)}` : ''
          }${f.targetSchemas ? ` refTargets=${JSON.stringify(f.targetSchemas)}` : ''}${
            f.ownedByHeadingSlot
              ? ` [OWNED BY PROSE SLOT '${f.ownedByHeadingSlot}' -> USE proseUpdates]`
              : ''
          }`,
      )
      const proseLines = schema.proseSlots.map(
        (s) =>
          `    - [prose] id="${s.id}" labels=${JSON.stringify(s.labels)} format=${s.format ?? 'text'}${
            s.required ? ' (required)' : ''
          }${s.to ? ` (to -> ${s.to})` : ''}`,
      )
      return [
        `Recipe '${schema.recipeId}' (${schema.name}): ${schema.description}`,
        ...(schema.authoringGuidelines.length > 0
          ? [`  Guidelines: ${schema.authoringGuidelines.join(' | ')}`]
          : []),
        ...fieldLines,
        ...proseLines,
      ].join('\n')
    })
    .join('\n\n')

  const upstreamBlock =
    upstreamContext.upstreamEntities.length > 0
      ? upstreamContext.upstreamEntities
          .map(
            (e) =>
              `  - ${e.entityId} (${e.recipeId}, ${e.filePath}): ${JSON.stringify(e.fields)}`,
          )
          .join('\n')
      : '  (none — root stage)'

  const targetsBlock = targetEntities
    .map((entity) => {
      const slotLines = entity.openSlots.map(
        (slot) =>
          `    * [${slot.kind}] pathOrSlotId="${slot.pathOrSlotId}" valueType=${slot.valueType} required=${slot.required} reason=${slot.reason}` +
          (slot.labels ? ` labels=${JSON.stringify(slot.labels)}` : '') +
          (slot.currentValueSummary ? ` current=${slot.currentValueSummary}` : '') +
          (slot.enumValues ? ` enumValues=${JSON.stringify(slot.enumValues)}` : '') +
          (slot.candidateTargets
            ? ` candidateTargets=${JSON.stringify(
                slot.candidateTargets.map((c) => ({
                  id: c.id,
                  recipeId: c.recipeId,
                  title: c.title,
                })),
              )}`
            : '') +
          (slot.hint ? ` | hint: ${slot.hint}` : ''),
      )
      return [
        `Entity ${entity.entityId} (recipe=${entity.recipeId}, file=${entity.filePath}):`,
        `  Current data preview: ${JSON.stringify(entity.data)}`,
        `  Open slots (${entity.openSlots.length}):`,
        ...slotLines,
      ].join('\n')
    })
    .join('\n\n')

  const body = [
    `## Stage Execution Request (Attempt ${attempt})`,
    `- Stage ID: ${stage.id}`,
    `- Title: ${stage.title}`,
    `- Description: ${stage.description}`,
    ...(stage.instructions ? [`- Stage Instructions: ${stage.instructions}`] : []),
    '',
    '## ID Lookup Index (`idsByRecipe`)',
    JSON.stringify(upstreamContext.idsByRecipe, null, 2),
    '',
    '## Target Recipe Contracts',
    schemaBlock || '(no schema summary requested)',
    '',
    `## Upstream Completed Entities (ancestors: ${upstreamContext.ancestorStageIds.join(', ') || 'none'})`,
    upstreamBlock,
    '',
    '## Target Entities Requiring Slot-Filling',
    targetsBlock,
  ].join('\n')

  const compiled = registry.compilePromptSet({
    ref: {
      ...baseRef,
      ...(extraInline ? { inlineAppend: extraInline } : {}),
    },
    body,
    variables: {
      blueprintId: blueprint.id,
      stageId: stage.id,
      attempt: String(attempt),
    },
    ...(remediationFeedback ? { remediationFeedback } : {}),
  })

  return {
    system: compiled.system,
    messages: compiled.messages,
    packId: compiled.packId,
    packVersion: compiled.packVersion,
    templateId: compiled.templateId,
    appliedFragmentIds: compiled.appliedFragmentIds,
    ...(compiled.langfusePromptName ? { langfusePromptName: compiled.langfusePromptName } : {}),
  }
}

export interface SlotFillInvocationResult {
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly batchProposal: SlotFillBatchProposal
  readonly usage?: AuthorAgentUsage
  readonly durationMs: number
}

export type MockSlotFillInvoker = (params: {
  readonly blueprintId: string
  readonly stageId: string
  readonly attempt: number
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly targetEntities: readonly EntitySlotSnapshot[]
  readonly upstreamContext: UpstreamContextSlice
  readonly system: string
  readonly messages: readonly ModelMessage[]
}) => Promise<SlotFillInvocationResult> | SlotFillInvocationResult

export async function invokeVercelAiSdkSlotFill(params: {
  readonly apiKey: string
  readonly baseUrl?: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly system?: string
  readonly messages: readonly ModelMessage[]
  readonly functionId?: string
}): Promise<SlotFillInvocationResult> {
  const t0 = Date.now()
  const chatModel = createVercelOpenAiModel({
    apiKey: params.apiKey,
    baseUrl: params.baseUrl ?? 'https://api.openai.com/v1',
    model: params.model,
  })
  const clampedEffort = params.reasoningEffort
    ? clampReasoningEffortForModel(params.model, params.reasoningEffort)
    : undefined

  const result = await generateText({
    model: chatModel,
    ...(params.system ? { system: params.system } : {}),
    messages: [...params.messages],
    output: Output.object({
      schema: SlotFillBatchProposalZodSchema,
      name: 'md_meta_slot_fill_batch',
      description: 'Deterministic slot-filling patch batch across target md-meta entities.',
    }),
    providerOptions: {
      openai: {
        strictJsonSchema: false,
        ...(clampedEffort ? { reasoningEffort: clampedEffort } : {}),
      },
    },
    ...(params.functionId
      ? { experimental_telemetry: { isEnabled: true, functionId: params.functionId } }
      : {}),
  })

  return {
    model: params.model,
    ...(clampedEffort ? { reasoningEffort: clampedEffort } : {}),
    batchProposal: result.output,
    usage: extractAiSdkUsage(result.usage),
    durationMs: Date.now() - t0,
  }
}

export const StageFillAttemptRecordZodSchema = z.object({
  attempt: z.number(),
  mode: z.enum(['llm', 'manual']),
  model: z.string(),
  reasoningEffort: z.enum(['none', 'low', 'medium', 'high']).optional(),
  proposedEntitiesCount: z.number(),
  appliedSetCount: z.number(),
  appliedProseCount: z.number(),
  remainingOpenSlots: z.number(),
  passedMissingLinkGate: z.boolean(),
  durationMs: z.number(),
  usage: z
    .object({
      promptTokens: z.number().optional(),
      completionTokens: z.number().optional(),
      reasoningTokens: z.number().optional(),
      totalTokens: z.number().optional(),
    })
    .optional(),
  remediationFeedback: z.string().optional(),
  proposals: z.array(SlotFillPatchProposalZodSchema),
})

export type ProcedureFillAttemptRecord = z.infer<typeof StageFillAttemptRecordZodSchema>

export interface ProcedureStageSuspendPayload {
  readonly runKind: 'procedure-stage'
  readonly runId: string
  readonly workspace: string
  readonly blueprintId: string
  readonly stageId: string
  readonly passed: boolean
  readonly remainingOpenSlots: number
  readonly touchedFiles: readonly string[]
  readonly attempts: readonly ProcedureFillAttemptRecord[]
  readonly filePreviews: readonly { readonly path: string; readonly content: string }[]
  readonly finalModel: string
  readonly langfuseTraceId?: string
  readonly promptForReviewer: string
}

export interface ProcedureStageResumeInput {
  readonly approved: boolean
  readonly reviewerNote?: string
  readonly commitToTarget?: boolean
}

export type ProcedureStreamEvent =
  | {
      readonly type: 'dag-start'
      readonly runId: string
      readonly blueprintId: string
      readonly strata: readonly (readonly string[])[]
    }
  | {
      readonly type: 'stage-skipped'
      readonly runId: string
      readonly stageId: string
      readonly reason: string
    }
  | {
      readonly type: 'slot-scan'
      readonly runId: string
      readonly blueprintId: string
      readonly stageId: string
      readonly entityCount: number
      readonly openSlotCount: number
      readonly openSlots: readonly OpenSlot[]
    }
  | {
      readonly type: 'attempt-start'
      readonly runId: string
      readonly stageId: string
      readonly attempt: number
      readonly maxAttempts: number
      readonly mode: 'llm' | 'manual'
      readonly model: string
    }
  | {
      readonly type: 'proposals-applied'
      readonly runId: string
      readonly stageId: string
      readonly attempt: number
      readonly entityIds: readonly string[]
      readonly appliedSetCount: number
      readonly appliedProseCount: number
      readonly touchedFiles: readonly string[]
    }
  | {
      readonly type: 'slot-verify'
      readonly runId: string
      readonly stageId: string
      readonly attempt: number
      readonly remainingOpenSlots: number
      readonly passedMissingLinkGate: boolean
      readonly passed: boolean
      readonly remediationFeedback?: string
    }
  | {
      readonly type: 'hitl-required'
      readonly payload: ProcedureStageSuspendPayload
    }
  | {
      readonly type: 'run-completed'
      readonly result: Record<string, unknown>
    }
  | {
      readonly type: 'run-error'
      readonly runId: string
      readonly error: string
    }

export const StageLoopStateSchema = z.object({
  runId: z.string(),
  blueprintId: z.string(),
  stageId: z.string(),
  attempt: z.number(),
  maxAttempts: z.number(),
  passed: z.boolean(),
  remainingOpenSlots: z.number(),
  passedMissingLinkGate: z.boolean(),
  remediationFeedback: z.string().optional(),
  finalModel: z.string(),
  touchedFiles: z.array(z.string()),
})

export type StageLoopState = z.infer<typeof StageLoopStateSchema>

export const StageFinalResultSchema = z.object({
  runId: z.string(),
  blueprintId: z.string(),
  stageId: z.string(),
  approved: z.boolean(),
  passed: z.boolean(),
  remainingOpenSlots: z.number(),
  committedFiles: z.array(z.string()),
  touchedFiles: z.array(z.string()),
  attempts: z.number(),
  finalModel: z.string(),
  langfuseTraceId: z.string().optional(),
  reviewerNote: z.string().optional(),
})

export type StageFinalResult = z.infer<typeof StageFinalResultSchema>

export const StageWorkflowStateSchema = z.object({
  runId: z.string(),
  workspace: z.string(),
  targetWorkspaceDir: z.string(),
  stagedDir: z.string(),
  tempRoot: z.string(),
  blueprintId: z.string(),
  stageId: z.string(),
  mode: z.enum(['llm', 'manual']),
  entityIdFilter: z.string().optional(),
  commitToTarget: z.boolean(),
  deferTargetCommitAndCleanup: z.boolean().default(false),
  routingSteps: z.array(
    z.object({
      model: z.string(),
      reasoningEffort: z.enum(['none', 'low', 'medium', 'high']),
    }),
  ),
  attempts: z.array(StageFillAttemptRecordZodSchema),
  touchedFiles: z.array(z.string()),
  traceId: z.string().optional(),
})

export type StageWorkflowState = z.infer<typeof StageWorkflowStateSchema>

export interface StageRuntimeServices {
  readonly adapter: MetaPlatformAdapter
  readonly promptRegistry: PromptPackRegistry
  readonly blueprint: ProcedureBlueprint
  readonly stage: ProcedureStageSpec
  readonly catalog: WorkspaceRecipeCatalog
  readonly env?: EvalEnvironmentConfig
  readonly telemetry: LangfuseTelemetrySession
  readonly mockSlotFiller?: MockSlotFillInvoker
  readonly manualProposals?: readonly SlotFillPatchProposal[]
  readonly onEvent?: (event: ProcedureStreamEvent) => void
}

export interface ManagedProcedureRun {
  readonly runId: string
  readonly workspace: string
  readonly blueprintId: string
  readonly stageId: string
  status: 'running' | 'suspended' | 'completed' | 'failed'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mastraRun: any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  requestContext: RequestContext<any>
  suspendedStepPath?: string[]
  suspendPayload?: ProcedureStageSuspendPayload
  finalResult?: Record<string, unknown>
  error?: string
  createdAt: string
}

export interface SlotFillingRuntimeConfig {
  readonly env?: EvalEnvironmentConfig
  readonly telemetry?: LangfuseTelemetrySession
  readonly defaultQualityMode?: AuthoringQualityMode
  readonly mockSlotFiller?: MockSlotFillInvoker
  readonly adapter?: MetaPlatformAdapter
  readonly promptRegistry?: PromptPackRegistry
  readonly workspaceDirs?: Readonly<Record<string, string>>
  readonly storage?: InMemoryStore
}

export interface StartProcedureStageFillRequest {
  readonly workspace?: string
  readonly blueprintId?: string
  readonly stageId: string
  readonly entityId?: string
  readonly mode?: 'llm' | 'manual'
  readonly qualityMode?: AuthoringQualityMode
  readonly maxAttempts?: number
  readonly manualProposals?: readonly SlotFillPatchProposal[]
  readonly commitToTarget?: boolean
}

export function stageWorkspaceCopy(
  workspace: string,
  targetWorkspaceDir: string,
): { readonly tempRoot: string; readonly stagedDir: string } {
  if (workspace === 'spec-ops' && resolve(targetWorkspaceDir) === resolve(DEFAULT_SPEC_OPS_DIR)) {
    const staged = stageIsolatedWorkspace()
    return { tempRoot: staged.tempRoot, stagedDir: staged.stagedSpecOpsDir }
  }
  const tempRoot = mkdtempSync(join(tmpdir(), 'md-meta-proc-'))
  const stagedDir = join(tempRoot, basename(targetWorkspaceDir) || 'workspace')
  cpSync(targetWorkspaceDir, stagedDir, {
    recursive: true,
    filter: (src) => {
      const name = basename(src)
      return name !== '.env' && !name.startsWith('.env.') && name !== '.change-manager'
    },
  })
  return { tempRoot, stagedDir }
}

export function copySafeProcedureArtifactsToTarget(
  stagedDir: string,
  targetDir: string,
  relPaths: readonly string[],
): string[] {
  const realTargetRoot = resolve(targetDir)
  const copied: string[] = []
  for (const rel of relPaths) {
    const cleanRel = rel.replace(/\\/g, '/').replace(/^\/+/, '')
    if (
      !cleanRel.startsWith('docs/') &&
      !cleanRel.startsWith('config/') &&
      !cleanRel.startsWith('schemas/') &&
      !cleanRel.startsWith('blueprints/') &&
      !cleanRel.startsWith('prompts/')
    ) {
      throw new Error(`Refused committing unexpected path outside managed dirs: ${rel}`)
    }
    const srcAbs = join(stagedDir, cleanRel)
    if (!existsSync(srcAbs)) continue
    const destAbs = resolve(realTargetRoot, cleanRel)
    const relCheck = relative(realTargetRoot, destAbs)
    if (relCheck.startsWith('..') || relCheck === '') {
      throw new Error(`Target commit path traversal blocked: ${rel}`)
    }
    mkdirSync(dirname(destAbs), { recursive: true })
    writeFileSync(destAbs, readFileSync(srcAbs, 'utf8'), 'utf8')
    copied.push(cleanRel)
  }
  return copied
}

function getStageServices(
  requestContext: RequestContext<{ services?: StageRuntimeServices; stagesById?: Record<string, StageRuntimeServices> }>,
  stageId: string,
): StageRuntimeServices {
  const perStage = requestContext.get('stagesById')?.[stageId]
  if (perStage) return perStage
  const direct = requestContext.get('services')
  if (direct) return direct
  throw new Error(`Missing StageRuntimeServices in RequestContext for stage '${stageId}'.`)
}

/**
 * Reusable core stage runner invoked by both single-stage `fillProcedureStage` and
 * multi-stage DAG sub-workflows in `procedure-dag-compiler.ts`.
 */
export function buildSingleStageSubWorkflow(workflowId: string) {
  const scanStep = createStep({
    id: 'scan_open_slots',
    inputSchema: z.object({
      runId: z.string(),
      stageId: z.string(),
      maxAttempts: z.number(),
    }),
    outputSchema: StageLoopStateSchema,
    stateSchema: StageWorkflowStateSchema,
    execute: async ({ inputData, state, requestContext }) => {
      const services = getStageServices(requestContext as never, inputData.stageId)
      const scan = scanWorkspaceOpenSlots({
        workspaceDir: state.stagedDir,
        blueprint: services.blueprint,
        stageId: services.stage.id,
        ...(state.entityIdFilter ? { entityIdFilter: state.entityIdFilter } : {}),
        catalog: services.catalog,
        includeMissingLinkReport: true,
        adapter: services.adapter,
      })

      services.onEvent?.({
        type: 'slot-scan',
        runId: state.runId,
        blueprintId: services.blueprint.id,
        stageId: services.stage.id,
        entityCount: scan.entities.length,
        openSlotCount: scan.totalOpenSlots,
        openSlots: scan.openSlots,
      })

      const passedMissingLinkGate = scan.missingLinkReport?.passed ?? true
      const alreadyClean =
        scan.totalOpenSlots === 0 &&
        passedMissingLinkGate &&
        (services.manualProposals?.length ?? 0) === 0

      return {
        runId: inputData.runId,
        blueprintId: services.blueprint.id,
        stageId: services.stage.id,
        attempt: 0,
        maxAttempts: inputData.maxAttempts,
        passed: alreadyClean,
        remainingOpenSlots: scan.totalOpenSlots,
        passedMissingLinkGate,
        ...(alreadyClean
          ? {}
          : {
              remediationFeedback: scan.missingLinkReport
                ? formatMissingLinkRemediationFeedback(scan.missingLinkReport)
                : undefined,
            }),
        finalModel: state.mode === 'manual' ? 'manual-form' : state.routingSteps[0]!.model,
        touchedFiles: [],
      }
    },
  })

  const fillAndVerifyStep = createStep({
    id: 'fill_and_verify_slots',
    inputSchema: StageLoopStateSchema,
    outputSchema: StageLoopStateSchema,
    stateSchema: StageWorkflowStateSchema,
    execute: async ({ inputData, state, setState, requestContext }) => {
      if (inputData.passed) {
        return inputData
      }
      const services = getStageServices(requestContext as never, inputData.stageId)

      const nextAttempt = inputData.attempt + 1
      const stepSpec =
        state.routingSteps[Math.min(nextAttempt - 1, state.routingSteps.length - 1)]!
      const attemptModel = state.mode === 'manual' ? 'manual-form' : stepSpec.model
      const attemptEffort = state.mode === 'manual' ? undefined : stepSpec.reasoningEffort

      services.onEvent?.({
        type: 'attempt-start',
        runId: state.runId,
        stageId: services.stage.id,
        attempt: nextAttempt,
        maxAttempts: inputData.maxAttempts,
        mode: state.mode,
        model: attemptModel,
      })

      const currentScan = scanWorkspaceOpenSlots({
        workspaceDir: state.stagedDir,
        blueprint: services.blueprint,
        stageId: services.stage.id,
        ...(state.entityIdFilter ? { entityIdFilter: state.entityIdFilter } : {}),
        catalog: services.catalog,
        includeMissingLinkReport: true,
        adapter: services.adapter,
      })

      const entitiesWithOpenSlots = currentScan.entities.filter((e) => e.openSlots.length > 0)
      const targetEntities =
        entitiesWithOpenSlots.length > 0 ? entitiesWithOpenSlots : currentScan.entities

      const upstream = sliceUpstreamContext({
        scan: currentScan,
        blueprint: services.blueprint,
        stageId: services.stage.id,
        catalog: services.catalog,
      })

      let proposals: SlotFillPatchProposal[] = []
      let invocationUsage: AuthorAgentUsage | undefined
      let durationMs = 0
      const t0 = Date.now()

      if (state.mode === 'manual') {
        proposals = [...(services.manualProposals ?? [])]
        durationMs = Date.now() - t0
      } else {
        const compiledPrompt = buildSlotFillPromptMessages({
          blueprint: services.blueprint,
          stage: services.stage,
          upstreamContext: upstream,
          targetEntities,
          remediationFeedback: inputData.remediationFeedback,
          attempt: nextAttempt,
          workspaceDir: state.stagedDir,
          promptRegistry: services.promptRegistry,
        })

        const invocation = await services.telemetry.traceGeneration(
          {
            name: `procedure-slot-fill:${services.blueprint.id}:${services.stage.id}:attempt-${nextAttempt}`,
            framework: 'mastra',
            model: attemptModel,
            reasoningEffort: attemptEffort,
            caseId: `${services.blueprint.id}/${services.stage.id}`,
            attempt: nextAttempt,
            stage: services.stage.id,
            inputSummary: `pack=${compiledPrompt.packId}/${compiledPrompt.templateId}; entities=${targetEntities.map((e) => e.entityId).join(',')}`,
          },
          async () => {
            const res = services.mockSlotFiller
              ? await services.mockSlotFiller({
                  blueprintId: services.blueprint.id,
                  stageId: services.stage.id,
                  attempt: nextAttempt,
                  model: attemptModel,
                  reasoningEffort: attemptEffort,
                  targetEntities,
                  upstreamContext: upstream,
                  system: compiledPrompt.system,
                  messages: compiledPrompt.messages,
                })
              : await invokeVercelAiSdkSlotFill({
                  apiKey: services.env!.openaiApiKey,
                  baseUrl: services.env!.openaiBaseUrl,
                  model: attemptModel,
                  reasoningEffort: attemptEffort,
                  system: compiledPrompt.system,
                  messages: compiledPrompt.messages,
                  functionId: `procedure-slot-fill:${services.blueprint.id}:${services.stage.id}:${attemptModel}`,
                })
            return {
              output: res,
              usage: res.usage,
              summary:
                res.batchProposal.summary ??
                `proposals:${res.batchProposal.proposals.map((p) => p.entityId).join(',')}`,
            }
          },
        )
        proposals = [...invocation.batchProposal.proposals]
        invocationUsage = invocation.usage
        durationMs = invocation.durationMs
      }

      const snapshotByEntityId = new Map(currentScan.entities.map((e) => [e.entityId, e]))
      let appliedSetCount = 0
      let appliedProseCount = 0
      const applyErrors: string[] = []
      const attemptTouched = new Set<string>()
      const mergedTouched = new Set<string>(state.touchedFiles)

      for (const proposal of proposals) {
        const snapshot = snapshotByEntityId.get(proposal.entityId)
        const res = applySlotFillProposal({
          workspaceDir: state.stagedDir,
          blueprint: services.blueprint,
          proposal,
          dryRun: false,
          ...(snapshot ? { entitySnapshot: snapshot } : {}),
          adapter: services.adapter,
        })
        appliedSetCount += res.appliedSetCount
        appliedProseCount += res.appliedProseCount
        for (const f of res.touchedFiles) {
          attemptTouched.add(f)
          mergedTouched.add(f)
        }
        if (!res.ok) {
          applyErrors.push(...res.errors)
        }
      }

      services.onEvent?.({
        type: 'proposals-applied',
        runId: state.runId,
        stageId: services.stage.id,
        attempt: nextAttempt,
        entityIds: proposals.map((p) => p.entityId),
        appliedSetCount,
        appliedProseCount,
        touchedFiles: Array.from(attemptTouched).sort(),
      })

      const postScan = scanWorkspaceOpenSlots({
        workspaceDir: state.stagedDir,
        blueprint: services.blueprint,
        stageId: services.stage.id,
        ...(state.entityIdFilter ? { entityIdFilter: state.entityIdFilter } : {}),
        catalog: services.catalog,
        includeMissingLinkReport: true,
        adapter: services.adapter,
      })

      const passedMissingLink = postScan.missingLinkReport?.passed ?? true
      const passed =
        applyErrors.length === 0 && postScan.totalOpenSlots === 0 && passedMissingLink

      const feedbackParts: string[] = []
      if (applyErrors.length > 0) {
        feedbackParts.push(`CLI patch errors:\n${applyErrors.join('\n')}`)
      }
      if (postScan.totalOpenSlots > 0) {
        feedbackParts.push(
          `Remaining open slots (${postScan.totalOpenSlots}):\n` +
            postScan.openSlots
              .map(
                (s) =>
                  `- ${s.entityId} [${s.kind}] ${s.pathOrSlotId} (${s.reason})${
                    s.candidateTargets?.length
                      ? ` candidates=[${s.candidateTargets.map((c) => c.id).join(', ')}]`
                      : ''
                  }`,
              )
              .join('\n'),
        )
      }
      if (postScan.missingLinkReport && !postScan.missingLinkReport.passed) {
        feedbackParts.push(formatMissingLinkRemediationFeedback(postScan.missingLinkReport))
      }
      const remediationFeedback =
        feedbackParts.length > 0 ? feedbackParts.join('\n\n') : undefined

      const nextAttempts: ProcedureFillAttemptRecord[] = [
        ...state.attempts,
        {
          attempt: nextAttempt,
          mode: state.mode,
          model: attemptModel,
          ...(attemptEffort ? { reasoningEffort: attemptEffort } : {}),
          proposedEntitiesCount: proposals.length,
          appliedSetCount,
          appliedProseCount,
          remainingOpenSlots: postScan.totalOpenSlots,
          passedMissingLinkGate: passedMissingLink,
          durationMs,
          ...(invocationUsage ? { usage: invocationUsage } : {}),
          ...(remediationFeedback ? { remediationFeedback } : {}),
          proposals,
        },
      ]

      const nextTouchedSorted = Array.from(mergedTouched).sort()
      await setState({
        ...state,
        attempts: nextAttempts,
        touchedFiles: nextTouchedSorted,
      })

      services.onEvent?.({
        type: 'slot-verify',
        runId: state.runId,
        stageId: services.stage.id,
        attempt: nextAttempt,
        remainingOpenSlots: postScan.totalOpenSlots,
        passedMissingLinkGate: passedMissingLink,
        passed,
        ...(remediationFeedback ? { remediationFeedback } : {}),
      })

      return {
        runId: inputData.runId,
        blueprintId: services.blueprint.id,
        stageId: services.stage.id,
        attempt: nextAttempt,
        maxAttempts: inputData.maxAttempts,
        passed,
        remainingOpenSlots: postScan.totalOpenSlots,
        passedMissingLinkGate: passedMissingLink,
        ...(remediationFeedback ? { remediationFeedback } : {}),
        finalModel: attemptModel,
        touchedFiles: nextTouchedSorted,
      }
    },
  })

  const approvalStep = createStep({
    id: 'stage_approval_gate',
    inputSchema: StageLoopStateSchema,
    outputSchema: StageFinalResultSchema,
    stateSchema: StageWorkflowStateSchema,
    resumeSchema: z.object({
      approved: z.boolean(),
      reviewerNote: z.string().optional(),
      commitToTarget: z.boolean().default(true),
    }),
    suspendSchema: z.object({
      runKind: z.literal('procedure-stage'),
      runId: z.string(),
      workspace: z.string(),
      blueprintId: z.string(),
      stageId: z.string(),
      passed: z.boolean(),
      remainingOpenSlots: z.number(),
      touchedFiles: z.array(z.string()),
      attempts: z.array(StageFillAttemptRecordZodSchema),
      filePreviews: z.array(
        z.object({
          path: z.string(),
          content: z.string(),
        }),
      ),
      finalModel: z.string(),
      langfuseTraceId: z.string().optional(),
      promptForReviewer: z.string(),
    }),
    execute: async ({ inputData, state, requestContext, resumeData, suspend }) => {
      const services = getStageServices(requestContext as never, inputData.stageId)
      const touched = [...state.touchedFiles].sort()

      if (services.stage.approvalGate === 'hitl' && !resumeData) {
        const filePreviews = touched.map((rel) => ({
          path: rel,
          content: existsSync(join(state.stagedDir, rel))
            ? readFileSync(join(state.stagedDir, rel), 'utf8')
            : '',
        }))
        const payload: ProcedureStageSuspendPayload = {
          runKind: 'procedure-stage',
          runId: state.runId,
          workspace: state.workspace,
          blueprintId: services.blueprint.id,
          stageId: services.stage.id,
          passed: inputData.passed,
          remainingOpenSlots: inputData.remainingOpenSlots,
          touchedFiles: touched,
          attempts: [...state.attempts],
          filePreviews,
          finalModel: inputData.finalModel,
          ...(state.traceId ? { langfuseTraceId: state.traceId } : {}),
          promptForReviewer: inputData.passed
            ? `Stage '${services.stage.id}' filled all required slots and passed Missing-Link checks. Approve to commit.`
            : `Stage '${services.stage.id}' ended with ${inputData.remainingOpenSlots} open slot(s) or gate failure.`,
        }
        services.onEvent?.({ type: 'hitl-required', payload })
        return await suspend({
          ...payload,
          touchedFiles: [...payload.touchedFiles],
          attempts: [...payload.attempts],
          filePreviews: payload.filePreviews.map((p) => ({ ...p })),
        })
      }

      const approved =
        services.stage.approvalGate === 'hitl'
          ? Boolean(resumeData?.approved && inputData.passed)
          : inputData.passed
      const shouldCommitNow =
        !state.deferTargetCommitAndCleanup &&
        (services.stage.approvalGate === 'hitl'
          ? Boolean(resumeData?.approved && inputData.passed && resumeData?.commitToTarget)
          : Boolean(inputData.passed && state.commitToTarget))

      try {
        const committedFiles = shouldCommitNow
          ? copySafeProcedureArtifactsToTarget(state.stagedDir, state.targetWorkspaceDir, touched)
          : []
        if (committedFiles.length > 0) {
          services.adapter.invalidateWorkspace?.(state.targetWorkspaceDir)
        }

        return {
          runId: inputData.runId,
          blueprintId: services.blueprint.id,
          stageId: services.stage.id,
          approved,
          passed: inputData.passed,
          remainingOpenSlots: inputData.remainingOpenSlots,
          committedFiles,
          touchedFiles: touched,
          attempts: inputData.attempt,
          finalModel: inputData.finalModel,
          ...(state.traceId ? { langfuseTraceId: state.traceId } : {}),
          ...(resumeData?.reviewerNote ? { reviewerNote: resumeData.reviewerNote } : {}),
        }
      } finally {
        if (!state.deferTargetCommitAndCleanup && state.tempRoot) {
          rmSync(state.tempRoot, { recursive: true, force: true })
        }
      }
    },
  })

  return createWorkflow({
    id: workflowId,
    inputSchema: z.object({
      runId: z.string(),
      stageId: z.string(),
      maxAttempts: z.number(),
    }),
    outputSchema: StageFinalResultSchema,
    stateSchema: StageWorkflowStateSchema,
  })
    .then(scanStep)
    .dountil(
      fillAndVerifyStep,
      async ({ inputData }) => inputData.passed || inputData.attempt >= inputData.maxAttempts,
    )
    .then(approvalStep)
    .commit()
}

export class SlotFillingProcedureRuntime {
  private readonly env?: EvalEnvironmentConfig
  private readonly telemetry: LangfuseTelemetrySession
  private readonly defaultQualityMode: AuthoringQualityMode
  private readonly mockSlotFiller?: MockSlotFillInvoker
  private readonly adapter: MetaPlatformAdapter
  private readonly promptRegistryOverride?: PromptPackRegistry
  private readonly workspaceDirs: Readonly<Record<string, string>>
  private readonly mastra: Mastra
  private readonly runs = new Map<string, ManagedProcedureRun>()

  constructor(config: SlotFillingRuntimeConfig = {}) {
    this.env = config.env
    this.telemetry = config.telemetry ?? createNoopLangfuseTelemetry()
    this.defaultQualityMode = config.defaultQualityMode ?? 'cost-first'
    this.mockSlotFiller = config.mockSlotFiller
    this.adapter = config.adapter ?? defaultMetaPlatformAdapter
    this.promptRegistryOverride = config.promptRegistry
    this.workspaceDirs = createWorkspaceDirMap({
      workspaceDirs: config.workspaceDirs,
    })

    const workflow = buildSingleStageSubWorkflow('fill-procedure-stage')
    this.mastra = new Mastra({
      storage: config.storage ?? new InMemoryStore(),
      workflows: {
        fillProcedureStage: workflow,
      },
    })
  }

  resolveWorkspaceDir(workspace: string = 'evidence-flow-graph'): string {
    const mapped = this.workspaceDirs[workspace as StudioWorkspaceId] ?? this.workspaceDirs[workspace]
    if (mapped) return mapped
    throw new Error(
      `Unknown workspace '${workspace}'. Registered workspaces: ${Object.keys(this.workspaceDirs).join(', ')}`,
    )
  }

  listProcedures(workspace: string = 'evidence-flow-graph'): {
    readonly workspace: string
    readonly workspaceDir: string
    readonly procedures: readonly {
      readonly filePath: string
      readonly blueprint: ProcedureBlueprint
      readonly validation: BlueprintValidationResult
    }[]
  } {
    const workspaceDir = this.resolveWorkspaceDir(workspace)
    const catalog = inspectWorkspaceRecipes(workspaceDir)
    const discovered = discoverWorkspaceBlueprints(workspaceDir, catalog)
    return {
      workspace,
      workspaceDir,
      procedures: discovered,
    }
  }

  scanOpenSlots(params: {
    readonly workspace?: string
    readonly blueprintId?: string
    readonly stageId?: string
    readonly entityId?: string
    readonly includeMissingLinkReport?: boolean
  }): WorkspaceSlotScanReport & { readonly blueprint?: ProcedureBlueprint } {
    const workspace = params.workspace ?? 'evidence-flow-graph'
    const workspaceDir = this.resolveWorkspaceDir(workspace)
    const catalog = inspectWorkspaceRecipes(workspaceDir)
    const discovered = discoverWorkspaceBlueprints(workspaceDir, catalog)
    const blueprint = params.blueprintId
      ? discovered.find((d) => d.blueprint.id === params.blueprintId)?.blueprint
      : discovered[0]?.blueprint

    if (params.blueprintId && !blueprint) {
      throw new Error(`Blueprint '${params.blueprintId}' not found in workspace '${workspace}'.`)
    }

    const report = scanWorkspaceOpenSlots({
      workspaceDir,
      ...(blueprint ? { blueprint } : {}),
      ...(params.stageId ? { stageId: params.stageId } : {}),
      ...(params.entityId ? { entityIdFilter: params.entityId } : {}),
      catalog,
      adapter: this.adapter,
      ...(params.includeMissingLinkReport !== undefined
        ? { includeMissingLinkReport: params.includeMissingLinkReport }
        : {}),
    })

    return {
      ...report,
      ...(blueprint ? { blueprint } : {}),
    }
  }

  getRunRecord(runId: string): ManagedProcedureRun | undefined {
    return this.runs.get(runId)
  }

  async startStageFill(
    request: StartProcedureStageFillRequest,
    onEvent?: (event: ProcedureStreamEvent) => void,
  ): Promise<ManagedProcedureRun> {
    const workspace = request.workspace ?? 'evidence-flow-graph'
    const targetWorkspaceDir = this.resolveWorkspaceDir(workspace)
    const catalog = inspectWorkspaceRecipes(targetWorkspaceDir)
    const discovered = discoverWorkspaceBlueprints(targetWorkspaceDir, catalog)
    const selected = request.blueprintId
      ? discovered.find((d) => d.blueprint.id === request.blueprintId)
      : discovered[0]

    if (!selected) {
      throw new Error(
        `No procedure blueprint${request.blueprintId ? ` '${request.blueprintId}'` : ''} found in workspace '${workspace}'.`,
      )
    }

    const blueprint = loadProcedureBlueprint(selected.filePath)
    const validation = validateProcedureBlueprint(blueprint, catalog)
    if (!validation.valid) {
      throw new Error(
        `Invalid procedure blueprint '${blueprint.id}': ${validation.diagnostics.map((d) => d.message).join('; ')}`,
      )
    }

    const stage = blueprint.stages.find((s) => s.id === request.stageId)
    if (!stage) {
      throw new Error(`Stage '${request.stageId}' not found in blueprint '${blueprint.id}'.`)
    }

    const mode: 'llm' | 'manual' =
      request.mode ??
      (request.manualProposals && request.manualProposals.length > 0 ? 'manual' : 'llm')

    if (mode === 'llm' && !this.mockSlotFiller && !this.env?.openaiApiKey) {
      throw new Error(
        'OpenAI API key is required for automated slot-filling (set OPENAI_API_KEY in .env or use mode="manual" / mockSlotFiller).',
      )
    }

    const qualityTier = request.qualityMode ?? stage.qualityTier ?? this.defaultQualityMode
    const routing = resolveModelLadder({
      stage: 'routine-spec-edit',
      criticality: 'standard',
      qualityOverride: qualityTier,
    })
    const routingSteps: ModelRoutingStep[] = [...routing.ladderSteps]
    const maxAttempts =
      mode === 'manual'
        ? 1
        : (request.maxAttempts ?? stage.maxEscalationAttempts ?? routingSteps.length)

    const { tempRoot, stagedDir } = stageWorkspaceCopy(workspace, targetWorkspaceDir)
    const runId = `proc-${Date.now()}-${randomUUID().slice(0, 6)}`

    const promptRegistry =
      this.promptRegistryOverride ?? createDefaultPromptPackRegistry(targetWorkspaceDir)

    const services: StageRuntimeServices = {
      adapter: this.adapter,
      promptRegistry,
      blueprint,
      stage,
      catalog,
      env: this.env,
      telemetry: this.telemetry,
      mockSlotFiller: this.mockSlotFiller,
      manualProposals: request.manualProposals,
      onEvent,
    }

    const requestContext = new RequestContext<{ services: StageRuntimeServices }>()
    requestContext.set('services', services)

    const workflow = this.mastra.getWorkflow('fillProcedureStage')
    const mastraRun = await workflow.createRun({ runId })

    const managed: ManagedProcedureRun = {
      runId,
      workspace,
      blueprintId: blueprint.id,
      stageId: stage.id,
      status: 'running',
      mastraRun,
      requestContext,
      createdAt: new Date().toISOString(),
    }
    this.runs.set(runId, managed)

    try {
      const { result: execOutput, traceId } = await this.telemetry.runTracedTrial(
        {
          batchId: runId,
          framework: 'mastra',
          routingMode: mode === 'manual' ? 'fixed' : 'tiered',
          qualityMode: qualityTier,
          caseId: `${blueprint.id}/${stage.id}`,
          category: 'procedure-slot-fill',
          primaryModel: mode === 'manual' ? 'manual-form' : routingSteps[0]!.model,
          label: `${blueprint.id}:${stage.id}:${mode}`,
        },
        async (traceHandle) => {
          const capturedTraceId = traceHandle.getTraceId()
          const initialState: StageWorkflowState = {
            runId,
            workspace,
            targetWorkspaceDir,
            stagedDir,
            tempRoot,
            blueprintId: blueprint.id,
            stageId: stage.id,
            mode,
            ...(request.entityId ? { entityIdFilter: request.entityId } : {}),
            commitToTarget: request.commitToTarget ?? false,
            deferTargetCommitAndCleanup: false,
            routingSteps: routingSteps.map((s) => ({
              model: s.model,
              reasoningEffort: s.reasoningEffort,
            })),
            attempts: [],
            touchedFiles: [],
            ...(capturedTraceId ? { traceId: capturedTraceId } : {}),
          }
          return await mastraRun.start({
            inputData: {
              runId,
              stageId: stage.id,
              maxAttempts,
            },
            initialState,
            requestContext,
            outputOptions: { includeState: true },
          })
        },
      )

      const finalState = execOutput.state as StageWorkflowState | undefined
      const effectiveTraceId = traceId ?? finalState?.traceId

      if (
        effectiveTraceId &&
        finalState?.attempts &&
        finalState.attempts.length > 0 &&
        (execOutput.status === 'suspended' || execOutput.status === 'success')
      ) {
        const firstAttempt = finalState.attempts[0]!
        const lastAttempt = finalState.attempts[finalState.attempts.length - 1]!
        const firstShotPassed =
          firstAttempt.remainingOpenSlots === 0 && firstAttempt.passedMissingLinkGate
        const finalPassed =
          lastAttempt.remainingOpenSlots === 0 && lastAttempt.passedMissingLinkGate
        const totalDurationMs = finalState.attempts.reduce((sum, a) => sum + a.durationMs, 0)
        const primaryModel = mode === 'manual' ? 'manual-form' : routingSteps[0]!.model

        await this.telemetry.recordTrialScores({
          traceId: effectiveTraceId,
          framework: 'mastra',
          caseId: `${blueprint.id}/${stage.id}`,
          primaryModel,
          finalModel: lastAttempt.model,
          firstShotPassed,
          finalPassed,
          escalated: finalState.attempts.length > 1 && lastAttempt.model !== primaryModel,
          attempts: finalState.attempts.length,
          totalDurationMs,
          lastGrade: {
            passed: finalPassed,
            metaCheckOk: lastAttempt.passedMissingLinkGate,
            ttscSyncOk: true,
            ttscAuditOk: true,
            taskChecksOk: lastAttempt.remainingOpenSlots === 0,
            failureCodes: finalPassed ? [] : ['SLOT_FILL_INCOMPLETE'],
            diagnostics: lastAttempt.remediationFeedback
              ? [lastAttempt.remediationFeedback]
              : [],
          },
        })
      }

      if (execOutput.status === 'suspended') {
        managed.status = 'suspended'
        managed.suspendedStepPath = execOutput.suspended?.[0]
        managed.suspendPayload = unwrapSuspendedPayload(execOutput)
      } else if (execOutput.status === 'success') {
        managed.status = 'completed'
        managed.finalResult = execOutput.result as Record<string, unknown>
        onEvent?.({ type: 'run-completed', result: managed.finalResult })
      } else {
        managed.status = 'failed'
        managed.error = JSON.stringify(execOutput)
        onEvent?.({ type: 'run-error', runId, error: managed.error })
      }
      return managed
    } catch (err) {
      managed.status = 'failed'
      managed.error = err instanceof Error ? err.message : String(err)
      rmSync(tempRoot, { recursive: true, force: true })
      onEvent?.({ type: 'run-error', runId, error: managed.error })
      throw err
    }
  }

  async resumeStageRun(
    runId: string,
    resumeData: ProcedureStageResumeInput,
  ): Promise<ManagedProcedureRun> {
    const managed = this.runs.get(runId)
    if (!managed) {
      throw new Error(`Unknown procedure runId '${runId}'.`)
    }
    if (managed.status !== 'suspended') {
      throw new Error(`Run '${runId}' is in status '${managed.status}', expected 'suspended'.`)
    }

    const res = await managed.mastraRun.resume({
      step: managed.suspendedStepPath ?? 'stage_approval_gate',
      resumeData: {
        approved: resumeData.approved,
        ...(resumeData.reviewerNote ? { reviewerNote: resumeData.reviewerNote } : {}),
        commitToTarget: resumeData.commitToTarget ?? true,
      },
      requestContext: managed.requestContext,
      outputOptions: { includeState: true },
    })

    if (res.status === 'success') {
      managed.status = 'completed'
      managed.finalResult = res.result as Record<string, unknown>
    } else if (res.status === 'suspended') {
      managed.status = 'suspended'
      managed.suspendedStepPath = res.suspended?.[0]
      managed.suspendPayload = unwrapSuspendedPayload(res)
    } else {
      managed.status = 'failed'
      managed.error = JSON.stringify(res)
    }
    return managed
  }
}

export function unwrapSuspendedPayload(execOutput: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly suspendPayload?: any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly steps?: Record<string, any>
  readonly suspended?: string[][]
}): ProcedureStageSuspendPayload | undefined {
  const stepPath = execOutput.suspended?.[0]
  const stepId = stepPath?.[stepPath.length - 1]
  if (stepId && execOutput.steps?.[stepId]?.suspendPayload) {
    return execOutput.steps[stepId].suspendPayload as ProcedureStageSuspendPayload
  }
  if (
    stepId &&
    execOutput.suspendPayload &&
    typeof execOutput.suspendPayload === 'object' &&
    stepId in execOutput.suspendPayload
  ) {
    return execOutput.suspendPayload[stepId] as ProcedureStageSuspendPayload
  }
  return execOutput.suspendPayload as ProcedureStageSuspendPayload | undefined
}

export function createSlotFillingProcedureRuntime(
  config: SlotFillingRuntimeConfig = {},
): SlotFillingProcedureRuntime {
  return new SlotFillingProcedureRuntime(config)
}
