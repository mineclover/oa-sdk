/**
 * Zod Schemas & TypeScript Contracts for Multi-Stage Procedure DAG Compilation & Runtime.
 */

import { type RequestContext } from '@mastra/core/request-context'
import { type MastraCompositeStore } from '@mastra/core/storage'
import { z } from 'zod'
import type { SpecVaultManager } from '../../../../packages/authoring-kit/src/vault/index.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import { type LangfuseTelemetrySession } from './langfuse-telemetry.js'
import { type MetaPlatformAdapter } from './meta-platform-adapter.js'
import { type AuthoringQualityMode } from './model-routing.js'
import {
  type ProcedureBlueprint,
  type SlotFillPatchProposal,
  StageKindZodSchema,
} from './procedure-blueprint.js'
import { type PromptPackRegistry } from './prompt-pack.js'
import { type WorkspaceRecipeCatalog } from './recipe-studio.js'
import { type MockSlotFillInvoker } from './slot-fill-prompt.js'
import {
  type ProcedureStageSuspendPayload,
  type ProcedureStreamEvent,
  StageFillAttemptRecordZodSchema,
} from './slot-fill-schemas.js'
import type { StudioStorageBackend } from './studio-storage.js'
import {
  type AgentDelegationBridge,
  type CorrelationEnvelope,
  type PmDomainEngineBridge,
  type StandardReturnEnvelopeSummary,
  type TailoredWorkPacketSummary,
} from './transport-executors.js'

export const DagStageSummaryZodSchema = z.object({
  stageId: z.string(),
  stageKind: StageKindZodSchema.optional(),
  status: z.enum(['completed', 'skipped', 'failed']),
  approved: z.boolean(),
  passed: z.boolean(),
  remainingOpenSlots: z.number(),
  attempts: z.number(),
  finalModel: z.string(),
  touchedFiles: z.array(z.string()),
  attemptRecords: z.array(StageFillAttemptRecordZodSchema),
  stageOutput: z.unknown().optional(),
  reason: z.string().optional(),
  reviewerNote: z.string().optional(),
})

export type DagStageSummary = z.infer<typeof DagStageSummaryZodSchema>

export const CorrelationEnvelopeZodSchema = z.object({
  runId: z.string(),
  workflowId: z.string(),
  processId: z.string(),
  meetingId: z.string().optional(),
  traceId: z.string().optional(),
})

export const SectionSealSummaryZodSchema = z.object({
  doc_seal: z.string(),
  sections: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      hash: z.string(),
    }),
  ),
})

export const DagTokenSchema = z.object({
  runId: z.string(),
  completedStageIds: z.array(z.string()),
  skippedStageIds: z.array(z.string()),
  touchedFiles: z.array(z.string()),
  allPassed: z.boolean(),
})

export type DagToken = z.infer<typeof DagTokenSchema>

export const ProcedureDagStateSchema = z.object({
  runId: z.string(),
  workspace: z.string(),
  blueprintId: z.string(),
  targetWorkspaceDir: z.string(),
  stagedDir: z.string(),
  artifactDir: z.string(),
  tempRoot: z.string(),
  commitToTarget: z.boolean(),
  qualityMode: z.enum(['cost-first', 'balanced', 'high-quality']),
  activeTags: z.array(z.string()),
  completedStageIds: z.array(z.string()),
  skippedStageIds: z.array(z.string()),
  touchedFiles: z.array(z.string()),
  stageSummaries: z.record(z.string(), DagStageSummaryZodSchema),
  stageOutputs: z.record(z.string(), z.unknown()),
  preSuspendByStage: z.record(z.string(), DagStageSummaryZodSchema).optional(),
  correlation: CorrelationEnvelopeZodSchema.optional(),
  traceId: z.string().optional(),
})

export type ProcedureDagState = z.infer<typeof ProcedureDagStateSchema>

export const ProcedureDagFinalResultZodSchema = z.object({
  runId: z.string(),
  blueprintId: z.string(),
  strata: z.array(z.array(z.string())),
  completedStageIds: z.array(z.string()),
  skippedStageIds: z.array(z.string()),
  approved: z.boolean(),
  passed: z.boolean(),
  committedFiles: z.array(z.string()),
  touchedFiles: z.array(z.string()),
  stageSummaries: z.record(z.string(), DagStageSummaryZodSchema),
  stageOutputs: z.record(z.string(), z.unknown()),
  correlation: CorrelationEnvelopeZodSchema.optional(),
  transferSeals: z.record(z.string(), z.string()),
  sectionHashesByFile: z.record(z.string(), SectionSealSummaryZodSchema),
  langfuseTraceId: z.string().optional(),
  vaultCommitId: z.string().optional(),
  vaultBranch: z.string().optional(),
  vaultRemoteSync: z
    .array(
      z.object({
        remote: z.string(),
        action: z.string(),
        status: z.string(),
        localCommitId: z.string().nullable(),
        remoteCommitId: z.string().nullable(),
        uploadedBlobs: z.number(),
        downloadedBlobs: z.number(),
        uploadedCommits: z.number(),
        downloadedCommits: z.number(),
        detail: z.string().optional(),
      }),
    )
    .optional(),
})

export type ProcedureDagFinalResult = z.infer<typeof ProcedureDagFinalResultZodSchema>

export interface DagRuntimeServices {
  readonly blueprint: ProcedureBlueprint
  readonly catalog?: WorkspaceRecipeCatalog
  readonly adapter: MetaPlatformAdapter
  readonly promptRegistry: PromptPackRegistry
  readonly env?: EvalEnvironmentConfig
  readonly telemetry: LangfuseTelemetrySession
  readonly vault?: SpecVaultManager
  readonly vaultBranch?: string
  readonly vaultTspEntrypoint?: string
  readonly mockSlotFiller?: MockSlotFillInvoker
  readonly manualProposalsByStage?: Readonly<Record<string, readonly SlotFillPatchProposal[]>>
  readonly pmBridge?: PmDomainEngineBridge
  readonly pmProducer?: (
    packet: TailoredWorkPacketSummary,
  ) => Promise<StandardReturnEnvelopeSummary> | StandardReturnEnvelopeSummary
  readonly agentBridge?: AgentDelegationBridge
  readonly cliBinaryPaths?: Readonly<Record<string, string>>
  readonly mcpServerPaths?: Readonly<Record<string, string>>
  readonly correlation?: CorrelationEnvelope
  readonly onEvent?: (event: ProcedureStreamEvent) => void
  readonly preSuspendByStage: Record<string, DagStageSummary>
  readonly branchDecisionByStage: Record<string, boolean>
}

export interface ManagedProcedureDagRun {
  readonly runId: string
  readonly workspace: string
  readonly blueprintId: string
  readonly strata: readonly (readonly string[])[]
  status: 'running' | 'suspended' | 'completed' | 'failed'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mastraRun: any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  requestContext: RequestContext<any>
  suspendedStepPath?: string[]
  suspendPayload?: ProcedureStageSuspendPayload
  finalResult?: ProcedureDagFinalResult
  stagedDir?: string
  tempRoot?: string
  vault?: SpecVaultManager
  vaultBranch?: string
  vaultTspEntrypoint?: string
  vaultDraftCommitId?: string
  vaultDraftBranch?: string
  error?: string
  createdAt: string
}

export interface ProcedureDagRuntimeConfig {
  readonly env?: EvalEnvironmentConfig
  readonly telemetry?: LangfuseTelemetrySession
  readonly defaultQualityMode?: AuthoringQualityMode
  readonly mockSlotFiller?: MockSlotFillInvoker
  readonly adapter?: MetaPlatformAdapter
  readonly promptRegistry?: PromptPackRegistry
  readonly workspaceDirs?: Readonly<Record<string, string>>
  readonly storage?: MastraCompositeStore
  readonly studioStorage?: StudioStorageBackend
  readonly agentBridge?: AgentDelegationBridge
  readonly cliBinaryPaths?: Readonly<Record<string, string>>
  readonly mcpServerPaths?: Readonly<Record<string, string>>
  readonly pmBridge?: PmDomainEngineBridge
  readonly pmProducer?: DagRuntimeServices['pmProducer']
  readonly vault?: SpecVaultManager
  readonly vaultBranch?: string
  readonly vaultTspEntrypoint?: string
}

export interface ResumeProcedureDagServiceOverrides {
  readonly agentBridge?: AgentDelegationBridge
  readonly cliBinaryPaths?: Readonly<Record<string, string>>
  readonly mcpServerPaths?: Readonly<Record<string, string>>
  readonly pmBridge?: PmDomainEngineBridge
  readonly pmProducer?: DagRuntimeServices['pmProducer']
  readonly vault?: SpecVaultManager
  readonly vaultBranch?: string
  readonly vaultTspEntrypoint?: string
  readonly manualProposalsByStage?: Readonly<Record<string, readonly SlotFillPatchProposal[]>>
  readonly onEvent?: (event: ProcedureStreamEvent) => void
}

export interface StartProcedureDagRequest {
  readonly workspace?: string
  readonly blueprintId?: string
  readonly blueprint?: ProcedureBlueprint
  readonly qualityMode?: AuthoringQualityMode
  readonly activeTags?: readonly string[]
  readonly manualProposalsByStage?: Readonly<Record<string, readonly SlotFillPatchProposal[]>>
  readonly commitToTarget?: boolean
  readonly artifactDir?: string
  readonly correlation?: CorrelationEnvelope
  readonly pmBridge?: PmDomainEngineBridge
  readonly pmProducer?: DagRuntimeServices['pmProducer']
  readonly agentBridge?: AgentDelegationBridge
  readonly cliBinaryPaths?: Readonly<Record<string, string>>
  readonly mcpServerPaths?: Readonly<Record<string, string>>
  readonly vault?: SpecVaultManager
  readonly vaultBranch?: string
  readonly vaultTspEntrypoint?: string
}
