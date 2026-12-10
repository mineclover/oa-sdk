/**
 * Shared Types, Context Interfaces & Zod Schemas for Studio Workflows (`authorDocument`, `createRecipe`).
 */

import { type MastraCompositeStore } from '@mastra/core/storage'
import { z } from 'zod'
import {
  type AuthorAgentUsage,
  type AuthoringBenchTask,
  type GradeResult,
} from '../../spec-ops/authoring-bench.js'
import {
  type AuthoringTurnMessage,
  type EvalAttemptReport,
  type MockModelInvoker,
} from './authoring-eval-core.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import { type LangfuseTelemetrySession } from './langfuse-telemetry.js'
import {
  type AuthoringCriticality,
  type AuthoringQualityMode,
  type AuthoringTaskStage,
  type ReasoningEffortLevel,
} from './model-routing.js'
import {
  type RecipeAssignmentBundle,
  type RecipeGenerationResult,
  type WorkspaceRecipeCatalog,
} from './recipe-studio.js'
import type { StudioStorageBackend } from './studio-storage.js'
import {
  type StudioWorkspaceDescriptor,
  type StudioWorkspaceId,
  type WorkspaceGradingStrategy,
} from './workspace-registry.js'

export interface RecipeMockInvokeParams {
  readonly recipeId: string
  readonly attempt: number
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly messages: readonly AuthoringTurnMessage[]
}

export type MockRecipeInvoker = (
  params: RecipeMockInvokeParams,
) => Promise<RecipeGenerationResult & { readonly usage?: AuthorAgentUsage }>

export type StudioProgressEvent =
  | {
      readonly type: 'stage'
      readonly runId: string
      readonly runKind: 'author' | 'recipe'
      readonly stage: string
      readonly message: string
    }
  | {
      readonly type: 'recipe-resolved'
      readonly runId: string
      readonly recipeId: string
      readonly matchedBy: RecipeAssignmentBundle['matchedBy']
      readonly version: string
    }
  | {
      readonly type: 'attempt-start'
      readonly runId: string
      readonly attempt: number
      readonly maxAttempts: number
      readonly model: string
      readonly reasoningEffort?: ReasoningEffortLevel
    }
  | {
      readonly type: 'attempt-graded'
      readonly runId: string
      readonly attempt: number
      readonly model: string
      readonly passed: boolean
      readonly durationMs: number
      readonly failureCodes: readonly string[]
      readonly diagnostics: readonly string[]
      readonly writtenFiles: readonly string[]
      readonly usage?: AuthorAgentUsage
    }
  | {
      readonly type: 'compile-audited'
      readonly runId: string
      readonly attempt: number
      readonly model: string
      readonly recipeId: string
      readonly aligned: boolean
      readonly issues: readonly string[]
    }
  | {
      readonly type: 'suspended'
      readonly runId: string
      readonly runKind: 'author' | 'recipe'
      readonly suspendPayload: unknown
    }
  | {
      readonly type: 'resumed'
      readonly runId: string
      readonly runKind: 'author' | 'recipe'
      readonly approved: boolean
      readonly result: unknown
    }
  | {
      readonly type: 'error'
      readonly runId: string
      readonly error: string
    }

export type StudioEventListener = (event: StudioProgressEvent) => void

export interface StartAuthorRunInput {
  readonly workspace?: StudioWorkspaceId
  readonly caseId?: string
  readonly prompt?: string
  readonly targetPaths?: readonly string[]
  readonly recipeId?: string
  readonly stage?: AuthoringTaskStage
  readonly criticality?: AuthoringCriticality
  readonly qualityMode?: AuthoringQualityMode
  readonly maxRetries?: number
  readonly targetCommitDir?: string
}

export interface StartRecipeRunInput {
  readonly recipeId: string
  readonly domainDescription: string
  readonly qualityMode?: AuthoringQualityMode
  readonly maxRetries?: number
  readonly updateTtscDoc?: boolean
  readonly targetCommitDir?: string
}

export interface ResumeStudioRunInput {
  readonly approved: boolean
  readonly reviewerNote?: string
  readonly commitToTarget?: boolean
}

export interface FilePreview {
  readonly path: string
  readonly content: string
}

export interface AuthorSuspendPayload {
  readonly runKind: 'author'
  readonly runId: string
  readonly caseId: string
  readonly recipeId: string
  readonly matchedBy: RecipeAssignmentBundle['matchedBy']
  readonly passedAllGates: boolean
  readonly writtenFiles: readonly string[]
  readonly filePreviews: readonly FilePreview[]
  readonly attempts: readonly EvalAttemptReport[]
  readonly finalModel: string
  readonly langfuseTraceId?: string
  readonly promptForReviewer: string
}

export interface RecipeSuspendPayload {
  readonly runKind: 'recipe'
  readonly runId: string
  readonly recipeId: string
  readonly domainProfileId: string
  readonly aligned: boolean
  readonly sampleDocRelPath: string
  readonly sampleCheckValid: boolean
  readonly sampleCheckErrors: readonly string[]
  readonly summary: string
  readonly markerProfileJson: string
  readonly compiledRecipeJson?: string
  readonly sampleDocContent: string
  readonly attempts: number
  readonly finalModel: string
  readonly langfuseTraceId?: string
  readonly promptForReviewer: string
}

export interface ManagedStudioRunSummary {
  readonly runId: string
  readonly runKind: 'author' | 'recipe'
  readonly status: 'running' | 'suspended' | 'completed' | 'rejected' | 'failed'
  readonly createdAt: string
  readonly qualityMode: AuthoringQualityMode
  readonly targetId: string
  readonly langfuseTraceId?: string
  readonly committedFiles?: readonly string[]
  readonly suspendPayload?: AuthorSuspendPayload | RecipeSuspendPayload
  readonly finalResult?: unknown
  readonly error?: string
}

export interface AuthorExecutionContext {
  readonly runKind: 'author'
  readonly workspace: StudioWorkspaceId
  readonly gradingStrategy: WorkspaceGradingStrategy
  readonly runId: string
  readonly qualityMode: AuthoringQualityMode
  readonly task: AuthoringBenchTask
  readonly initialDiagnostics?: readonly string[]
  readonly routingSteps: readonly {
    readonly model: string
    readonly reasoningEffort?: ReasoningEffortLevel
  }[]
  readonly primaryModel: string
  readonly messages: AuthoringTurnMessage[]
  readonly tempRoot: string
  readonly stagedSpecOpsDir: string
  readonly targetCommitDir?: string
  readonly attempts: EvalAttemptReport[]
  readonly onEvent?: StudioEventListener
  recipeBundle?: RecipeAssignmentBundle
  lastGrade?: GradeResult
  traceId?: string
  pendingSuspendPayload?: AuthorSuspendPayload
}

export interface RecipeExecutionContext {
  readonly runKind: 'recipe'
  readonly runId: string
  readonly recipeId: string
  readonly domainDescription: string
  readonly qualityMode: AuthoringQualityMode
  readonly steps: readonly {
    readonly model: string
    readonly reasoningEffort?: ReasoningEffortLevel
  }[]
  readonly catalog: WorkspaceRecipeCatalog
  readonly tempRoot: string
  readonly stagedSpecOpsDir: string
  readonly updateTtscDoc: boolean
  readonly targetCommitDir?: string
  readonly onEvent?: StudioEventListener
  previousErrors: string[]
  lastGeneration?: RecipeGenerationResult & { readonly usage?: AuthorAgentUsage }
  lastCompileFiles: readonly { readonly relPath: string }[]
  lastSampleCheck?: {
    readonly sampleDocRelPath: string
    readonly sampleContent: string
    readonly metaCheckValid: boolean
    readonly metaCheckErrors: readonly string[]
  }
  attemptsUsed: number
  finalModel: string
  traceId?: string
  pendingSuspendPayload?: RecipeSuspendPayload
}

export interface ManagedRunRecord {
  summary: ManagedStudioRunSummary
  mastraRun?: {
    resume: (args: {
      step: string
      resumeData: unknown
    }) => Promise<{ status: string; result?: unknown; error?: unknown }>
  }
  tempRoot: string
}

export interface SpecOpsStudioConfig {
  readonly env?: EvalEnvironmentConfig
  readonly telemetry?: LangfuseTelemetrySession
  readonly specOpsDir?: string
  readonly workspaceDirs?: Readonly<Record<string, string>>
  readonly workspaces?: readonly StudioWorkspaceDescriptor[]
  readonly defaultQualityMode?: AuthoringQualityMode
  readonly storage?: MastraCompositeStore
  readonly studioStorage?: StudioStorageBackend
  readonly mockAuthorInvoker?: MockModelInvoker
  readonly mockRecipeInvoker?: MockRecipeInvoker
}

export const AuthorLoopStateSchema = z.object({
  runId: z.string(),
  attempt: z.number(),
  maxAttempts: z.number(),
  passed: z.boolean(),
  firstShotPassed: z.boolean(),
  escalated: z.boolean(),
  lastWrittenFiles: z.array(z.string()),
  lastFailureCodes: z.array(z.string()),
  lastDiagnostics: z.array(z.string()),
  finalModel: z.string(),
})

export const AuthorFinalResultSchema = z.object({
  runId: z.string(),
  approved: z.boolean(),
  passedAllGates: z.boolean(),
  committedFiles: z.array(z.string()),
  reviewerNote: z.string().optional(),
})

export const RecipeLoopStateSchema = z.object({
  runId: z.string(),
  attempt: z.number(),
  maxAttempts: z.number(),
  aligned: z.boolean(),
  recipeId: z.string(),
  domainProfileId: z.string(),
  summary: z.string(),
  finalModel: z.string(),
  issues: z.array(z.string()),
})

export const RecipeSampleVerifiedSchema = RecipeLoopStateSchema.extend({
  sampleDocRelPath: z.string(),
  sampleCheckValid: z.boolean(),
  sampleCheckErrors: z.array(z.string()),
})

export const RecipeFinalResultSchema = z.object({
  runId: z.string(),
  approved: z.boolean(),
  recipeId: z.string(),
  aligned: z.boolean(),
  sampleCheckValid: z.boolean(),
  committedFiles: z.array(z.string()),
  reviewerNote: z.string().optional(),
})
