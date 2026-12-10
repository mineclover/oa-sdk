/**
 * Slot-Filling Prompt Compilation & Vercel AI SDK v7 Structured Output Invoker.
 */

import { generateText, type ModelMessage, Output } from 'ai'
import { type AuthorAgentUsage } from '../../spec-ops/authoring-bench.js'
import { createVercelOpenAiModel, extractAiSdkUsage } from './aisdk-runner.js'
import {
  clampReasoningEffortForModel,
  type ReasoningEffortLevel,
} from './model-routing.js'
import {
  type EntitySlotSnapshot,
  type UpstreamContextSlice,
} from './open-slot-scanner.js'
import {
  type ProcedureBlueprint,
  type ProcedureStageSpec,
  type SlotFillBatchProposal,
  SlotFillBatchProposalZodSchema,
} from './procedure-blueprint.js'
import {
  createDefaultPromptPackRegistry,
  type PromptPackRegistry,
  type PromptSetReference,
} from './prompt-pack.js'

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
