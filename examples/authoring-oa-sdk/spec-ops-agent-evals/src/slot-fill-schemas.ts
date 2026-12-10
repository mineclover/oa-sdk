/**
 * Slot-Filling Workflow Zod Schemas & TypeScript Contracts.
 */

import { type RequestContext } from '@mastra/core/request-context'
import { type MastraCompositeStore } from '@mastra/core/storage'
import { z } from 'zod'
import { type AuthoringQualityMode } from './model-routing.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import { type LangfuseTelemetrySession } from './langfuse-telemetry.js'
import { type MetaPlatformAdapter } from './meta-platform-adapter.js'
import {
  type OpenSlot,
  type ProcedureBlueprint,
  type ProcedureStageSpec,
  type SlotFillPatchProposal,
  SlotFillPatchProposalZodSchema,
} from './procedure-blueprint.js'
import { type PromptPackRegistry } from './prompt-pack.js'
import { type WorkspaceRecipeCatalog } from './recipe-studio.js'
import { type MockSlotFillInvoker } from './slot-fill-prompt.js'
import type { StudioStorageBackend } from './studio-storage.js'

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
  stagedDir?: string
  tempRoot?: string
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
  readonly storage?: MastraCompositeStore
  readonly studioStorage?: StudioStorageBackend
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
