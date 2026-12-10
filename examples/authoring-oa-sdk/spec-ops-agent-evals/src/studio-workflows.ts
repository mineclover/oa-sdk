/**
 * Production Mastra + Vercel AI SDK v7 Operational Studio Runtime.
 *
 * Unifies two HITL-capable Mastra workflows backed by OpenAI GPT-6 (`cost-first` default)
 * and `@langfuse/otel` generation + v3 score tracing:
 *  1. `authorDocument`: Dynamic recipe resolution -> `.dountil()` 4-gate authoring/escalation loop -> `suspend/resume` editorial gate.
 *  2. `createRecipe`: AI recipe drafting -> `.dountil()` `meta profile sync-marker` compile/audit loop -> sample scaffold + `meta check --strict` -> `suspend/resume` registry gate.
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
import { InMemoryStore } from '@mastra/core/storage'
import { createStep, createWorkflow } from '@mastra/core/workflows'
import { generateText, Output } from 'ai'
import { z } from 'zod'
import {
  gradeIsolatedWorkspace,
  stageIsolatedWorkspace,
  writeAgentOutputsSafely,
  type AuthorAgentOutput,
  type AuthorAgentUsage,
  type AuthoringBenchTask,
  type GradeResult,
} from '../../spec-ops/authoring-bench.js'
import {
  createVercelOpenAiModel,
  extractAiSdkUsage,
  invokeVercelAiSdkAuthor,
  toAiSdkMessages,
} from './aisdk-runner.js'
import {
  type AuthoringTurnMessage,
  buildCaseInitialModelMessages,
  extractTurnMessageText,
  filterCases,
  parseRawJsonPreservingEmbeddedFences,
  resolveRoutingPlan,
  type EvalAttemptReport,
  type MockModelInvoker,
} from './authoring-eval-core.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import {
  createNoopLangfuseTelemetry,
  type LangfuseTelemetrySession,
} from './langfuse-telemetry.js'
import {
  evaluateMissingLinkGate,
  formatMissingLinkRemediationFeedback,
  inspectWorkspaceGraph,
} from './missing-link-gate.js'
import {
  clampReasoningEffortForModel,
  formatGateRemediationFeedback,
  type AuthoringCriticality,
  type AuthoringQualityMode,
  type AuthoringTaskStage,
  type ReasoningEffortLevel,
} from './model-routing.js'
import {
  buildLayeredAuthoringPrompt,
  synthesizeMinimalRecipeSpecimen,
} from './prompt-architecture.js'
import {
  DEFAULT_SPEC_OPS_DIR,
  RecipeGenerationResultZodSchema,
  buildRecipeDraftMessages,
  inspectWorkspaceRecipes,
  resolveRecipeForRequest,
  resolveRecipeModelSteps,
  runSyncMarkerCompileAndAudit,
  scaffoldSampleDocFromRecipe,
  writeMarkerProfileFile,
  type RecipeAssignmentBundle,
  type RecipeGenerationResult,
  type WorkspaceRecipeCatalog,
} from './recipe-studio.js'
import {
  CHARACTER_BIBLE_DIR,
  createWorkspaceDescriptorMap,
  EVIDENCE_FLOW_GRAPH_DIR,
  type StudioWorkspaceDescriptor,
  type StudioWorkspaceId,
  type WorkspaceGradingStrategy,
} from './workspace-registry.js'

export {
  CHARACTER_BIBLE_DIR,
  EVIDENCE_FLOW_GRAPH_DIR,
  type StudioWorkspaceDescriptor,
  type StudioWorkspaceId,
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

interface AuthorExecutionContext {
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

interface RecipeExecutionContext {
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

interface ManagedRunRecord {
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
  readonly storage?: InMemoryStore
  readonly mockAuthorInvoker?: MockModelInvoker
  readonly mockRecipeInvoker?: MockRecipeInvoker
}

const AuthorLoopStateSchema = z.object({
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

const AuthorFinalResultSchema = z.object({
  runId: z.string(),
  approved: z.boolean(),
  passedAllGates: z.boolean(),
  committedFiles: z.array(z.string()),
  reviewerNote: z.string().optional(),
})

const RecipeLoopStateSchema = z.object({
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

const RecipeSampleVerifiedSchema = RecipeLoopStateSchema.extend({
  sampleDocRelPath: z.string(),
  sampleCheckValid: z.boolean(),
  sampleCheckErrors: z.array(z.string()),
})

const RecipeFinalResultSchema = z.object({
  runId: z.string(),
  approved: z.boolean(),
  recipeId: z.string(),
  aligned: z.boolean(),
  sampleCheckValid: z.boolean(),
  committedFiles: z.array(z.string()),
  reviewerNote: z.string().optional(),
})

export async function invokeVercelAiSdkRecipeDraft(params: {
  readonly apiKey: string
  readonly baseUrl: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly messages: readonly AuthoringTurnMessage[]
  readonly functionId?: string
}): Promise<RecipeGenerationResult & { readonly usage?: AuthorAgentUsage }> {
  const model = createVercelOpenAiModel({
    apiKey: params.apiKey,
    baseUrl: params.baseUrl,
    model: params.model,
  })
  const clampedEffort = params.reasoningEffort
    ? clampReasoningEffortForModel(params.model, params.reasoningEffort)
    : undefined
  const prepared = toAiSdkMessages(params.messages)

  const result = await generateText({
    model,
    ...(prepared.system ? { system: prepared.system } : {}),
    messages: prepared.messages,
    output: Output.object({ schema: RecipeGenerationResultZodSchema }),
    providerOptions: {
      openai: {
        strictJsonSchema: false,
        ...(clampedEffort ? { reasoningEffort: clampedEffort } : {}),
      },
    },
    maxRetries: 1,
    abortSignal: AbortSignal.timeout(120_000),
    experimental_telemetry: {
      isEnabled: true,
      functionId: params.functionId ?? `ai-sdk:recipe:${params.model}`,
    },
  })

  const usage = extractAiSdkUsage(result.usage)
  if (result.output) {
    return {
      ...result.output,
      ...(usage ? { usage } : {}),
    }
  }
  const parsedRaw = parseRawJsonPreservingEmbeddedFences(result.text.trim())
  const validated = RecipeGenerationResultZodSchema.parse(parsedRaw)
  return {
    ...validated,
    ...(usage ? { usage } : {}),
  }
}

function buildFreeformAuthorTask(params: {
  readonly descriptor: StudioWorkspaceDescriptor
  readonly stagedSpecOpsDir: string
  readonly prompt: string
  readonly targetPaths?: readonly string[]
  readonly stage: AuthoringTaskStage
  readonly criticality: AuthoringCriticality
}): AuthoringBenchTask {
  const baselineContext = params.descriptor.defaultContextFiles.filter((p) =>
    existsSync(join(params.stagedSpecOpsDir, p)),
  )
  const extras = (params.targetPaths ?? [])
    .map((p) => p.replace(/^\/+/, ''))
    .filter((p) => existsSync(join(params.stagedSpecOpsDir, p)))
  const contextFiles = [...new Set([...baselineContext, ...extras])]

  return {
    id: `freeform-${Date.now()}`,
    title: params.descriptor.defaultTitle,
    stage: params.stage,
    criticality: params.criticality,
    prompt: params.prompt,
    contextFiles,
    verifyTask: () => ({ ok: true, codes: [], diagnostics: [] }),
  }
}

function stageStudioWorkspace(params: {
  readonly descriptor: StudioWorkspaceDescriptor
}): { readonly tempRoot: string; readonly stagedDir: string } {
  if (
    params.descriptor.id === 'spec-ops' &&
    resolve(params.descriptor.dir) === resolve(DEFAULT_SPEC_OPS_DIR)
  ) {
    const staged = stageIsolatedWorkspace()
    return { tempRoot: staged.tempRoot, stagedDir: staged.stagedSpecOpsDir }
  }
  const safePrefix = params.descriptor.id.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 24)
  const tempRoot = mkdtempSync(join(tmpdir(), `studio-${safePrefix}-`))
  const stagedDir = join(tempRoot, basename(params.descriptor.dir))
  cpSync(params.descriptor.dir, stagedDir, {
    recursive: true,
    filter: (src) => {
      const name = basename(src)
      return (
        name !== '.env' &&
        !name.startsWith('.env.') &&
        name !== '.change-manager' &&
        name !== '.spec-vault'
      )
    },
  })
  return { tempRoot, stagedDir }
}

function copySafeArtifactsToTarget(
  stagedSpecOpsDir: string,
  targetSpecOpsDir: string,
  relPaths: readonly string[],
): string[] {
  const realTargetRoot = resolve(targetSpecOpsDir)
  const copied: string[] = []
  for (const rel of relPaths) {
    const cleanRel = rel.replace(/\\/g, '/').replace(/^\/+/, '')
    if (
      !cleanRel.startsWith('docs/') &&
      !cleanRel.startsWith('config/') &&
      !cleanRel.startsWith('schemas/')
    ) {
      throw new Error(`Refused committing unexpected path outside managed dirs: ${rel}`)
    }
    const srcAbs = join(stagedSpecOpsDir, cleanRel)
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

export class SpecOpsStudioRuntime {
  private readonly env?: EvalEnvironmentConfig
  private readonly telemetry: LangfuseTelemetrySession
  private readonly specOpsDir: string
  private readonly workspacesById: Map<string, StudioWorkspaceDescriptor>
  private readonly defaultQualityMode: AuthoringQualityMode
  private readonly mockAuthorInvoker?: MockModelInvoker
  private readonly mockRecipeInvoker?: MockRecipeInvoker
  private readonly mastra: Mastra
  private readonly authorContexts = new Map<string, AuthorExecutionContext>()
  private readonly recipeContexts = new Map<string, RecipeExecutionContext>()
  private readonly runs = new Map<string, ManagedRunRecord>()

  constructor(config: SpecOpsStudioConfig = {}) {
    this.env = config.env
    this.telemetry = config.telemetry ?? createNoopLangfuseTelemetry()
    this.specOpsDir = config.specOpsDir ?? DEFAULT_SPEC_OPS_DIR
    this.workspacesById = createWorkspaceDescriptorMap({
      specOpsDir: this.specOpsDir,
      workspaceDirs: config.workspaceDirs,
      workspaces: config.workspaces,
    })
    this.defaultQualityMode = config.defaultQualityMode ?? 'cost-first'
    this.mockAuthorInvoker = config.mockAuthorInvoker
    this.mockRecipeInvoker = config.mockRecipeInvoker

    const authorWf = this.buildAuthorWorkflow()
    const recipeWf = this.buildRecipeWorkflow()

    this.mastra = new Mastra({
      storage: config.storage ?? new InMemoryStore(),
      workflows: {
        authorDocument: authorWf,
        createRecipe: recipeWf,
      },
    })
  }

  get langfuseEnabled(): boolean {
    return this.telemetry.enabled
  }

  get qualityMode(): AuthoringQualityMode {
    return this.defaultQualityMode
  }

  listWorkspaces(): readonly StudioWorkspaceDescriptor[] {
    return [...this.workspacesById.values()]
  }

  getWorkspaceDirMap(): Readonly<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const [id, desc] of this.workspacesById.entries()) {
      out[id] = desc.dir
    }
    return out
  }

  resolveWorkspaceDescriptor(
    workspace: StudioWorkspaceId = 'spec-ops',
  ): StudioWorkspaceDescriptor {
    const found = this.workspacesById.get(workspace)
    if (!found) {
      throw new Error(
        `Unknown workspace '${workspace}'. Registered workspaces: ${[...this.workspacesById.keys()].join(', ')}`,
      )
    }
    return found
  }

  resolveWorkspaceDir(workspace: StudioWorkspaceId = 'spec-ops'): string {
    return this.resolveWorkspaceDescriptor(workspace).dir
  }

  listRecipes(workspace: StudioWorkspaceId = 'spec-ops'): WorkspaceRecipeCatalog {
    return inspectWorkspaceRecipes(this.resolveWorkspaceDir(workspace))
  }

  inspectGraph(workspace: StudioWorkspaceId = 'spec-ops') {
    return inspectWorkspaceGraph({
      workspaceDir: this.resolveWorkspaceDir(workspace),
    })
  }

  listRuns(): readonly ManagedStudioRunSummary[] {
    return [...this.runs.values()]
      .map((r) => r.summary)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  }

  getRun(runId: string): ManagedStudioRunSummary | undefined {
    return this.runs.get(runId)?.summary
  }

  private buildAuthorWorkflow() {
    const resolveRecipeStep = createStep({
      id: 'resolve_recipe_and_route',
      inputSchema: z.object({
        runId: z.string(),
        maxAttempts: z.number(),
        recipeId: z.string().optional(),
        targetPaths: z.array(z.string()).optional(),
        prompt: z.string().optional(),
      }),
      outputSchema: AuthorLoopStateSchema,
      execute: async ({ inputData }) => {
        const ctx = this.authorContexts.get(inputData.runId)
        if (!ctx) throw new Error(`Missing author context for run ${inputData.runId}`)

        ctx.onEvent?.({
          type: 'stage',
          runId: ctx.runId,
          runKind: 'author',
          stage: 'resolve_recipe_and_route',
          message: '워크스페이스 레시피 카탈로그 조회 및 규약 바인딩 중...',
        })

        const catalog = inspectWorkspaceRecipes(ctx.stagedSpecOpsDir)
        const assignment = resolveRecipeForRequest(catalog, {
          recipeId: inputData.recipeId,
          targetPaths: inputData.targetPaths,
          prompt: inputData.prompt,
        })
        ctx.recipeBundle = assignment

        // Apply 4-layer deterministic prompt architecture (L0..L3):
        // rebuild freeform requests cleanly with synthesized L2 specimens; prepend L1+L2 to preset bench cases.
        if (ctx.gradingStrategy !== 'spec-ops-4gate' || !ctx.task.id.startsWith('case-')) {
          const layered = buildLayeredAuthoringPrompt({
            taskId: ctx.task.id,
            title: ctx.task.title,
            prompt: ctx.task.prompt,
            workspaceDir: ctx.stagedSpecOpsDir,
            contextFiles: ctx.task.contextFiles,
            recipeBundle: assignment,
            initialDiagnostics: ctx.initialDiagnostics,
          })
          const pureMessages: AuthoringTurnMessage[] = [
            ...(layered.system
              ? [{ role: 'system' as const, content: layered.system }]
              : []),
            ...layered.messages,
          ]
          ctx.messages.splice(0, ctx.messages.length, ...pureMessages)
        } else if (ctx.messages.length > 0) {
          const lastIdx = ctx.messages.length - 1
          const originalUser = extractTurnMessageText(ctx.messages[lastIdx]!)
          const specimen = synthesizeMinimalRecipeSpecimen(assignment)
          ctx.messages[lastIdx] = {
            role: 'user',
            content: `${assignment.promptContract}\n\n### L2 최소 유효 스니펫\n${specimen}\n\n${originalUser}`,
          }
        }

        ctx.onEvent?.({
          type: 'recipe-resolved',
          runId: ctx.runId,
          recipeId: assignment.recipe.id,
          matchedBy: assignment.matchedBy,
          version: assignment.recipe.version,
        })

        return {
          runId: inputData.runId,
          attempt: 0,
          maxAttempts: inputData.maxAttempts,
          passed: false,
          firstShotPassed: false,
          escalated: false,
          lastWrittenFiles: [],
          lastFailureCodes: [],
          lastDiagnostics: [],
          finalModel: ctx.primaryModel,
        }
      },
    })

    const authorAndGradeStep = createStep({
      id: 'author_and_grade',
      inputSchema: AuthorLoopStateSchema,
      outputSchema: AuthorLoopStateSchema,
      execute: async ({ inputData }) => {
        const ctx = this.authorContexts.get(inputData.runId)
        if (!ctx) throw new Error(`Missing author context for run ${inputData.runId}`)

        const nextAttempt = inputData.attempt + 1
        const stepSpec =
          ctx.routingSteps[Math.min(nextAttempt - 1, ctx.routingSteps.length - 1)]!
        const attemptModel = stepSpec.model
        const attemptEffort = stepSpec.reasoningEffort

        ctx.onEvent?.({
          type: 'attempt-start',
          runId: ctx.runId,
          attempt: nextAttempt,
          maxAttempts: inputData.maxAttempts,
          model: attemptModel,
          reasoningEffort: attemptEffort,
        })

        const t0 = Date.now()
        const output = await this.telemetry.traceGeneration(
          {
            name: `studio-author:${ctx.task.id}:attempt-${nextAttempt}`,
            framework: 'mastra',
            model: attemptModel,
            reasoningEffort: attemptEffort,
            caseId: ctx.task.id,
            attempt: nextAttempt,
            stage: ctx.task.stage,
            inputSummary: ctx.task.prompt.slice(0, 300),
          },
          async () => {
            const res = this.mockAuthorInvoker
              ? await this.mockAuthorInvoker({
                  framework: 'mastra',
                  caseId: ctx.task.id,
                  attempt: nextAttempt,
                  model: attemptModel,
                  reasoningEffort: attemptEffort,
                  messages: ctx.messages,
                })
              : await invokeVercelAiSdkAuthor({
                  apiKey: this.env!.openaiApiKey,
                  baseUrl: this.env!.openaiBaseUrl,
                  model: attemptModel,
                  reasoningEffort: attemptEffort,
                  messages: ctx.messages,
                  functionId: `studio-author:${ctx.task.id}:${attemptModel}`,
                })
            return {
              output: res,
              usage: res.usage,
              summary:
                res.summary ??
                `files:${res.files.map((f) => f.path).join(',')}`,
            }
          },
        )
        const durationMs = Date.now() - t0

        const writtenFiles = writeAgentOutputsSafely(
          ctx.stagedSpecOpsDir,
          output.files,
        )

        let grade: GradeResult
        let remediationText: string
        if (ctx.gradingStrategy === 'missing-link-gate') {
          const mlReport = evaluateMissingLinkGate({
            workspaceDir: ctx.stagedSpecOpsDir,
          })
          grade = {
            passed: mlReport.passed,
            metaCheckOk: mlReport.passed,
            ttscSyncOk: true,
            ttscAuditOk: true,
            taskChecksOk:
              mlReport.brokenGraphEdges.length === 0 &&
              mlReport.orphanNodes.length === 0 &&
              mlReport.domainHookIssues.length === 0,
            failureCodes: [...mlReport.failureCodes],
            diagnostics: [...mlReport.diagnostics],
          }
          remediationText = formatMissingLinkRemediationFeedback(mlReport)
        } else {
          grade = gradeIsolatedWorkspace(ctx.stagedSpecOpsDir, ctx.task)
          remediationText = formatGateRemediationFeedback(
            grade.diagnostics,
            grade.failureCodes,
          )
        }
        ctx.lastGrade = grade

        ctx.attempts.push({
          attempt: nextAttempt,
          providerUsed: 'openai',
          modelUsed: attemptModel,
          ...(attemptEffort ? { reasoningEffort: attemptEffort } : {}),
          durationMs,
          ...(typeof output.usage?.promptTokens === 'number'
            ? { promptTokens: output.usage.promptTokens }
            : {}),
          ...(typeof output.usage?.completionTokens === 'number'
            ? { completionTokens: output.usage.completionTokens }
            : {}),
          ...(typeof output.usage?.reasoningTokens === 'number'
            ? { reasoningTokens: output.usage.reasoningTokens }
            : {}),
          passed: grade.passed,
          writtenFiles,
          failureCodes: grade.failureCodes,
          diagnostics: grade.diagnostics,
        })

        ctx.onEvent?.({
          type: 'attempt-graded',
          runId: ctx.runId,
          attempt: nextAttempt,
          model: attemptModel,
          passed: grade.passed,
          durationMs,
          failureCodes: grade.failureCodes,
          diagnostics: grade.diagnostics,
          writtenFiles,
          usage: output.usage,
        })

        if (!grade.passed && nextAttempt < inputData.maxAttempts) {
          ctx.messages.push({
            role: 'assistant',
            content: JSON.stringify({
              summary: output.summary,
              files: output.files,
            }),
          })
          ctx.messages.push({ role: 'user', content: remediationText })
        }

        return {
          runId: inputData.runId,
          attempt: nextAttempt,
          maxAttempts: inputData.maxAttempts,
          passed: grade.passed,
          firstShotPassed:
            nextAttempt === 1 ? grade.passed : inputData.firstShotPassed,
          escalated: inputData.escalated || attemptModel !== ctx.primaryModel,
          lastWrittenFiles: writtenFiles,
          lastFailureCodes: [...grade.failureCodes],
          lastDiagnostics: [...grade.diagnostics],
          finalModel: attemptModel,
        }
      },
    })

    const editorialApprovalStep = createStep({
      id: 'editorial_approval',
      inputSchema: AuthorLoopStateSchema,
      outputSchema: AuthorFinalResultSchema,
      suspendSchema: z.custom<AuthorSuspendPayload>(),
      resumeSchema: z.object({
        approved: z.boolean(),
        reviewerNote: z.string().optional(),
        commitToTarget: z.boolean().optional(),
      }),
      execute: async ({ inputData, resumeData, suspend }) => {
        const ctx = this.authorContexts.get(inputData.runId)
        if (!ctx) throw new Error(`Missing author context for run ${inputData.runId}`)

        if (!resumeData) {
          const filePreviews: FilePreview[] = inputData.lastWrittenFiles.map(
            (rel) => ({
              path: rel,
              content: existsSync(join(ctx.stagedSpecOpsDir, rel))
                ? readFileSync(join(ctx.stagedSpecOpsDir, rel), 'utf8')
                : '',
            }),
          )
          const payload: AuthorSuspendPayload = {
            runKind: 'author',
            runId: ctx.runId,
            caseId: ctx.task.id,
            recipeId: ctx.recipeBundle?.recipe.id ?? 'interface-spec',
            matchedBy: ctx.recipeBundle?.matchedBy ?? 'default',
            passedAllGates: inputData.passed,
            writtenFiles: inputData.lastWrittenFiles,
            filePreviews,
            attempts: [...ctx.attempts],
            finalModel: inputData.finalModel,
            ...(ctx.traceId ? { langfuseTraceId: ctx.traceId } : {}),
            promptForReviewer: inputData.passed
              ? '4-게이트 검증을 통과했습니다. 생성된 Markdown + yaml meta Diff를 검토하고 승인하세요.'
              : '최대 재시도 후 일부 게이트가 실패했습니다. 검토 후 반려하거나 보완하세요.',
          }
          ctx.pendingSuspendPayload = payload
          return await suspend(payload)
        }

        try {
          let committedFiles: string[] = []
          if (
            resumeData.approved &&
            inputData.passed &&
            resumeData.commitToTarget &&
            ctx.targetCommitDir
          ) {
            committedFiles = copySafeArtifactsToTarget(
              ctx.stagedSpecOpsDir,
              ctx.targetCommitDir,
              inputData.lastWrittenFiles,
            )
          }
          return {
            runId: inputData.runId,
            approved: resumeData.approved && inputData.passed,
            passedAllGates: inputData.passed,
            committedFiles,
            ...(resumeData.reviewerNote
              ? { reviewerNote: resumeData.reviewerNote }
              : {}),
          }
        } finally {
          this.authorContexts.delete(inputData.runId)
          rmSync(ctx.tempRoot, { recursive: true, force: true })
        }
      },
    })

    return createWorkflow({
      id: 'studio-author-document',
      inputSchema: z.object({
        runId: z.string(),
        maxAttempts: z.number(),
        recipeId: z.string().optional(),
        targetPaths: z.array(z.string()).optional(),
        prompt: z.string().optional(),
      }),
      outputSchema: AuthorFinalResultSchema,
    })
      .then(resolveRecipeStep)
      .dountil(
        authorAndGradeStep,
        async ({ inputData }) =>
          inputData.passed || inputData.attempt >= inputData.maxAttempts,
      )
      .then(editorialApprovalStep)
      .commit()
  }

  private buildRecipeWorkflow() {
    const draftAndCompileStep = createStep({
      id: 'draft_and_compile_recipe',
      inputSchema: RecipeLoopStateSchema,
      outputSchema: RecipeLoopStateSchema,
      execute: async ({ inputData }) => {
        const ctx = this.recipeContexts.get(inputData.runId)
        if (!ctx) throw new Error(`Missing recipe context for run ${inputData.runId}`)

        const nextAttempt = inputData.attempt + 1
        const stepSpec =
          ctx.steps[Math.min(nextAttempt - 1, ctx.steps.length - 1)]!
        const attemptModel = stepSpec.model
        const attemptEffort = stepSpec.reasoningEffort

        ctx.onEvent?.({
          type: 'attempt-start',
          runId: ctx.runId,
          attempt: nextAttempt,
          maxAttempts: inputData.maxAttempts,
          model: attemptModel,
          reasoningEffort: attemptEffort,
        })

        const messages = buildRecipeDraftMessages({
          recipeId: ctx.recipeId,
          domainDescription: ctx.domainDescription,
          existingCatalog: ctx.catalog,
          previousErrors: ctx.previousErrors,
        })

        const drafted = await this.telemetry.traceGeneration(
          {
            name: `studio-recipe:${ctx.recipeId}:attempt-${nextAttempt}`,
            framework: 'mastra',
            model: attemptModel,
            reasoningEffort: attemptEffort,
            caseId: `recipe:${ctx.recipeId}`,
            attempt: nextAttempt,
            stage: 'recipe-compile',
            inputSummary: ctx.domainDescription.slice(0, 300),
          },
          async () => {
            const res = this.mockRecipeInvoker
              ? await this.mockRecipeInvoker({
                  recipeId: ctx.recipeId,
                  attempt: nextAttempt,
                  model: attemptModel,
                  reasoningEffort: attemptEffort,
                  messages,
                })
              : await invokeVercelAiSdkRecipeDraft({
                  apiKey: this.env!.openaiApiKey,
                  baseUrl: this.env!.openaiBaseUrl,
                  model: attemptModel,
                  reasoningEffort: attemptEffort,
                  messages,
                  functionId: `studio-recipe:${ctx.recipeId}:${attemptModel}`,
                })
            return {
              output: res,
              usage: res.usage,
              summary: res.summary,
            }
          },
        )

        ctx.lastGeneration = drafted
        ctx.attemptsUsed = nextAttempt
        ctx.finalModel = attemptModel

        const markerProfilePath = writeMarkerProfileFile(
          ctx.stagedSpecOpsDir,
          drafted.markerProfile,
        )
        const audit = runSyncMarkerCompileAndAudit({
          workspaceDir: ctx.stagedSpecOpsDir,
          markerProfilePath,
          recipeId: drafted.markerProfile.id,
          domainId: ctx.catalog.domainProfile.id,
          apply: true,
          updateTtscDoc: ctx.updateTtscDoc,
        })

        ctx.lastCompileFiles = audit.files
        ctx.previousErrors = [...audit.issues]

        ctx.onEvent?.({
          type: 'compile-audited',
          runId: ctx.runId,
          attempt: nextAttempt,
          model: attemptModel,
          recipeId: audit.recipeId,
          aligned: audit.ok,
          issues: audit.issues,
        })

        return {
          runId: inputData.runId,
          attempt: nextAttempt,
          maxAttempts: inputData.maxAttempts,
          aligned: audit.ok,
          recipeId: drafted.markerProfile.id,
          domainProfileId: audit.domainProfileId,
          summary: drafted.summary,
          finalModel: attemptModel,
          issues: [...audit.issues],
        }
      },
    })

    const scaffoldSampleStep = createStep({
      id: 'scaffold_and_verify_sample',
      inputSchema: RecipeLoopStateSchema,
      outputSchema: RecipeSampleVerifiedSchema,
      execute: async ({ inputData }) => {
        const ctx = this.recipeContexts.get(inputData.runId)
        if (!ctx || !ctx.lastGeneration) {
          throw new Error(`Missing recipe generation state for ${inputData.runId}`)
        }

        ctx.onEvent?.({
          type: 'stage',
          runId: ctx.runId,
          runKind: 'recipe',
          stage: 'scaffold_and_verify_sample',
          message: `레시피 \`${inputData.recipeId}\` 샘플 문서 스캐폴드 및 meta check --strict 실행 중...`,
        })

        const verification = inputData.aligned
          ? scaffoldSampleDocFromRecipe({
              workspaceDir: ctx.stagedSpecOpsDir,
              recipeId: inputData.recipeId,
              sampleDocRelPath: ctx.lastGeneration.sampleDocRelPath,
              sampleEntityId: ctx.lastGeneration.sampleEntityId,
              title: ctx.lastGeneration.sampleTitle,
              markerProfile: ctx.lastGeneration.markerProfile,
            })
          : {
              ok: false,
              sampleDocRelPath: ctx.lastGeneration.sampleDocRelPath,
              sampleContent: '',
              metaCheckValid: false,
              metaCheckErrors: ['sync-marker alignment failed prior to scaffold'],
            }

        ctx.lastSampleCheck = {
          sampleDocRelPath: verification.sampleDocRelPath,
          sampleContent: verification.sampleContent,
          metaCheckValid: verification.metaCheckValid,
          metaCheckErrors: verification.metaCheckErrors,
        }

        return {
          ...inputData,
          sampleDocRelPath: verification.sampleDocRelPath,
          sampleCheckValid: verification.metaCheckValid,
          sampleCheckErrors: [...verification.metaCheckErrors],
        }
      },
    })

    const approveRecipeStep = createStep({
      id: 'approve_recipe_registration',
      inputSchema: RecipeSampleVerifiedSchema,
      outputSchema: RecipeFinalResultSchema,
      suspendSchema: z.custom<RecipeSuspendPayload>(),
      resumeSchema: z.object({
        approved: z.boolean(),
        reviewerNote: z.string().optional(),
        commitToTarget: z.boolean().optional(),
      }),
      execute: async ({ inputData, resumeData, suspend }) => {
        const ctx = this.recipeContexts.get(inputData.runId)
        if (!ctx || !ctx.lastGeneration) {
          throw new Error(`Missing recipe context for ${inputData.runId}`)
        }

        if (!resumeData) {
          const compiledRecipePath = join(
            ctx.stagedSpecOpsDir,
            'schemas',
            `${inputData.recipeId}.recipe.json`,
          )
          const compiledRecipeJson = existsSync(compiledRecipePath)
            ? readFileSync(compiledRecipePath, 'utf8')
            : undefined

          const payload: RecipeSuspendPayload = {
            runKind: 'recipe',
            runId: ctx.runId,
            recipeId: inputData.recipeId,
            domainProfileId: inputData.domainProfileId,
            aligned: inputData.aligned,
            sampleDocRelPath: inputData.sampleDocRelPath,
            sampleCheckValid: inputData.sampleCheckValid,
            sampleCheckErrors: inputData.sampleCheckErrors,
            summary: inputData.summary,
            markerProfileJson: JSON.stringify(
              ctx.lastGeneration.markerProfile,
              null,
              2,
            ),
            ...(compiledRecipeJson ? { compiledRecipeJson } : {}),
            sampleDocContent: ctx.lastSampleCheck?.sampleContent ?? '',
            attempts: ctx.attemptsUsed,
            finalModel: ctx.finalModel,
            ...(ctx.traceId ? { langfuseTraceId: ctx.traceId } : {}),
            promptForReviewer:
              inputData.aligned && inputData.sampleCheckValid
                ? 'sync-marker 13종 드리프트 감사 및 샘플 문서 meta check --strict를 통과했습니다. 레시피 등록을 승인하세요.'
                : '레시피 컴파일 또는 샘플 검증 중 경고가 발생했습니다. 내용을 확인하세요.',
          }
          ctx.pendingSuspendPayload = payload
          return await suspend(payload)
        }

        try {
          let committedFiles: string[] = []
          if (
            resumeData.approved &&
            inputData.aligned &&
            resumeData.commitToTarget &&
            ctx.targetCommitDir
          ) {
            const candidateRels = [
              `config/${inputData.recipeId}.marker-profile.json`,
              ...ctx.lastCompileFiles.map((f) => f.relPath),
              inputData.sampleDocRelPath,
            ]
            committedFiles = copySafeArtifactsToTarget(
              ctx.stagedSpecOpsDir,
              ctx.targetCommitDir,
              [...new Set(candidateRels)],
            )
          }
          return {
            runId: inputData.runId,
            approved: resumeData.approved && inputData.aligned,
            recipeId: inputData.recipeId,
            aligned: inputData.aligned,
            sampleCheckValid: inputData.sampleCheckValid,
            committedFiles,
            ...(resumeData.reviewerNote
              ? { reviewerNote: resumeData.reviewerNote }
              : {}),
          }
        } finally {
          this.recipeContexts.delete(inputData.runId)
          rmSync(ctx.tempRoot, { recursive: true, force: true })
        }
      },
    })

    return createWorkflow({
      id: 'studio-create-recipe',
      inputSchema: RecipeLoopStateSchema,
      outputSchema: RecipeFinalResultSchema,
    })
      .dountil(
        draftAndCompileStep,
        async ({ inputData }) =>
          inputData.aligned || inputData.attempt >= inputData.maxAttempts,
      )
      .then(scaffoldSampleStep)
      .then(approveRecipeStep)
      .commit()
  }

  async startAuthorRun(
    input: StartAuthorRunInput,
    onEvent?: StudioEventListener,
  ): Promise<ManagedStudioRunSummary> {
    if (!this.mockAuthorInvoker && !this.env?.openaiApiKey) {
      throw new Error('OpenAI API key is required for live author runs')
    }
    const workspace: StudioWorkspaceId = input.workspace ?? 'spec-ops'
    const descriptor = this.resolveWorkspaceDescriptor(workspace)
    const qualityMode = input.qualityMode ?? this.defaultQualityMode
    const maxAttempts = 1 + (input.maxRetries ?? 2)
    const runId = randomUUID()
    const createdAt = new Date().toISOString()

    const { tempRoot, stagedDir: stagedSpecOpsDir } = stageStudioWorkspace({
      descriptor,
    })
    let task: AuthoringBenchTask
    let initialMessages: AuthoringTurnMessage[]
    let initialDiagnostics: readonly string[] | undefined
    let resolvedTargetPaths = input.targetPaths ? [...input.targetPaths] : undefined
    let routing: {
      readonly primaryModel: string
      readonly steps: readonly {
        readonly model: string
        readonly reasoningEffort?: ReasoningEffortLevel
      }[]
    }

    if (input.caseId) {
      const matched = filterCases([input.caseId])[0]
      if (!matched) {
        rmSync(tempRoot, { recursive: true, force: true })
        throw new Error(`Unknown authoring caseId: ${input.caseId}`)
      }
      task = matched
      if (!resolvedTargetPaths?.length) {
        resolvedTargetPaths = matched.contextFiles.filter(
          (p) =>
            p.startsWith('docs/') &&
            p !== 'docs/README.md' &&
            p !== 'docs/DOCUMENTATION-GUIDE.md',
        )
      }
      const seeded = matched.seedWorkspace?.(stagedSpecOpsDir)
      initialDiagnostics = seeded?.initialDiagnostics
      initialMessages = buildCaseInitialModelMessages(
        matched,
        stagedSpecOpsDir,
        seeded?.initialDiagnostics,
      )
      routing = resolveRoutingPlan({
        authoringCase: matched,
        routingMode: 'tiered',
        qualityMode,
        fixedModel: 'gpt-6-luna',
      })
    } else {
      if (!input.prompt?.trim()) {
        rmSync(tempRoot, { recursive: true, force: true })
        throw new Error('Either `caseId` or `prompt` is required')
      }
      const stage = input.stage ?? 'routine-spec-edit'
      const criticality = input.criticality ?? 'standard'
      task = buildFreeformAuthorTask({
        descriptor,
        stagedSpecOpsDir,
        prompt: input.prompt.trim(),
        targetPaths: input.targetPaths,
        stage,
        criticality,
      })
      const category =
        stage === 'new-doc-and-hub' || stage === 'architecture-design'
          ? ('design-and-hub' as const)
          : stage === 'contract-governance' || stage === 'critical-release'
            ? ('lifecycle-governance' as const)
            : ('spec-modification' as const)
      const pseudoCase = {
        ...task,
        category,
        description: input.prompt.trim().slice(0, 200),
        expectedFiles: input.targetPaths ?? descriptor.defaultTargetPaths,
      }
      initialMessages = buildCaseInitialModelMessages(pseudoCase, stagedSpecOpsDir)
      routing = resolveRoutingPlan({
        authoringCase: pseudoCase,
        routingMode: 'tiered',
        qualityMode,
        fixedModel: 'gpt-6-luna',
      })
    }

    const ctx: AuthorExecutionContext = {
      runKind: 'author',
      workspace,
      gradingStrategy: descriptor.gradingStrategy,
      runId,
      qualityMode,
      task,
      ...(initialDiagnostics ? { initialDiagnostics } : {}),
      routingSteps: routing.steps,
      primaryModel: routing.primaryModel,
      messages: initialMessages,
      tempRoot,
      stagedSpecOpsDir,
      targetCommitDir: input.targetCommitDir,
      attempts: [],
      onEvent,
    }
    this.authorContexts.set(runId, ctx)

    const initialSummary: ManagedStudioRunSummary = {
      runId,
      runKind: 'author',
      status: 'running',
      createdAt,
      qualityMode,
      targetId: task.id,
    }
    const record: ManagedRunRecord = {
      summary: initialSummary,
      tempRoot,
    }
    this.runs.set(runId, record)

    try {
      const wf = this.mastra.getWorkflow('authorDocument')
      const mastraRun = await wf.createRun()
      record.mastraRun = mastraRun as ManagedRunRecord['mastraRun']

      const traced = await this.telemetry.runTracedTrial(
        {
          batchId: `studio-author-${runId}`,
          framework: 'mastra',
          routingMode: 'tiered',
          qualityMode,
          caseId: task.id,
          category: 'studio-author',
          primaryModel: routing.primaryModel,
          label: `studio-author-${qualityMode}`,
        },
        async ({ getTraceId }) => {
          const startRes = await mastraRun.start({
            inputData: {
              runId,
              maxAttempts,
              ...(input.recipeId ? { recipeId: input.recipeId } : {}),
              ...(resolvedTargetPaths ? { targetPaths: resolvedTargetPaths } : {}),
              ...(input.prompt ? { prompt: input.prompt } : {}),
            },
          })

          const traceId = getTraceId()
          ctx.traceId = traceId
          if (ctx.lastGrade && traceId) {
            const totalDurationMs = ctx.attempts.reduce(
              (acc, a) => acc + a.durationMs,
              0,
            )
            await this.telemetry.recordTrialScores({
              traceId,
              framework: 'mastra',
              caseId: task.id,
              primaryModel: routing.primaryModel,
              finalModel:
                ctx.attempts[ctx.attempts.length - 1]?.modelUsed ??
                routing.primaryModel,
              firstShotPassed: ctx.attempts[0]?.passed === true,
              finalPassed: ctx.attempts[ctx.attempts.length - 1]?.passed === true,
              escalated: ctx.attempts.some(
                (a) => a.modelUsed !== routing.primaryModel,
              ),
              attempts: ctx.attempts.length,
              totalDurationMs,
              lastGrade: ctx.lastGrade,
            })
          }
          return { startRes, traceId }
        },
      )

      const startOut = traced.result.startRes as {
        status: string
        suspendPayload?: AuthorSuspendPayload
        result?: unknown
        error?: unknown
      }
      const traceId = traced.traceId ?? traced.result.traceId
      const rawSuspendPayload = ctx.pendingSuspendPayload ?? startOut.suspendPayload
      if (startOut.status === 'suspended' && rawSuspendPayload) {
        const suspendPayload: AuthorSuspendPayload = {
          ...rawSuspendPayload,
          ...(traceId ? { langfuseTraceId: traceId } : {}),
        }
        record.summary = {
          ...record.summary,
          status: 'suspended',
          ...(traceId ? { langfuseTraceId: traceId } : {}),
          suspendPayload,
        }
        onEvent?.({
          type: 'suspended',
          runId,
          runKind: 'author',
          suspendPayload,
        })
      } else {
        record.summary = {
          ...record.summary,
          status: startOut.status === 'success' ? 'completed' : 'failed',
          ...(traceId ? { langfuseTraceId: traceId } : {}),
          finalResult: startOut.result,
          ...(startOut.error ? { error: String(startOut.error) } : {}),
        }
        this.authorContexts.delete(runId)
        rmSync(tempRoot, { recursive: true, force: true })
      }
      return record.summary
    } catch (err) {
      this.authorContexts.delete(runId)
      rmSync(tempRoot, { recursive: true, force: true })
      const msg = err instanceof Error ? err.message : String(err)
      record.summary = {
        ...record.summary,
        status: 'failed',
        error: msg,
      }
      onEvent?.({ type: 'error', runId, error: msg })
      throw err
    }
  }

  async startRecipeRun(
    input: StartRecipeRunInput,
    onEvent?: StudioEventListener,
  ): Promise<ManagedStudioRunSummary> {
    if (!this.mockRecipeInvoker && !this.env?.openaiApiKey) {
      throw new Error('OpenAI API key is required for live recipe creation runs')
    }
    const qualityMode = input.qualityMode ?? this.defaultQualityMode
    const maxAttempts = 1 + (input.maxRetries ?? 2)
    const runId = randomUUID()
    const createdAt = new Date().toISOString()

    const { tempRoot, stagedSpecOpsDir } = stageIsolatedWorkspace()
    const catalog = inspectWorkspaceRecipes(stagedSpecOpsDir)
    const steps = resolveRecipeModelSteps(qualityMode)

    const ctx: RecipeExecutionContext = {
      runKind: 'recipe',
      runId,
      recipeId: input.recipeId,
      domainDescription: input.domainDescription,
      qualityMode,
      steps,
      catalog,
      tempRoot,
      stagedSpecOpsDir,
      updateTtscDoc: input.updateTtscDoc === true,
      targetCommitDir: input.targetCommitDir,
      onEvent,
      previousErrors: [],
      lastCompileFiles: [],
      attemptsUsed: 0,
      finalModel: steps[0]!.model,
    }
    this.recipeContexts.set(runId, ctx)

    const initialSummary: ManagedStudioRunSummary = {
      runId,
      runKind: 'recipe',
      status: 'running',
      createdAt,
      qualityMode,
      targetId: input.recipeId,
    }
    const record: ManagedRunRecord = {
      summary: initialSummary,
      tempRoot,
    }
    this.runs.set(runId, record)

    try {
      const wf = this.mastra.getWorkflow('createRecipe')
      const mastraRun = await wf.createRun()
      record.mastraRun = mastraRun as ManagedRunRecord['mastraRun']

      const traced = await this.telemetry.runTracedTrial(
        {
          batchId: `studio-recipe-${runId}`,
          framework: 'mastra',
          routingMode: 'tiered',
          qualityMode,
          caseId: `recipe:${input.recipeId}`,
          category: 'studio-recipe',
          primaryModel: steps[0]!.model,
          label: `studio-recipe-${qualityMode}`,
        },
        async ({ getTraceId }) => {
          const startRes = await mastraRun.start({
            inputData: {
              runId,
              attempt: 0,
              maxAttempts,
              aligned: false,
              recipeId: input.recipeId,
              domainProfileId: catalog.domainProfile.id,
              summary: '',
              finalModel: steps[0]!.model,
              issues: [],
            },
          })
          const traceId = getTraceId()
          ctx.traceId = traceId
          return { startRes, traceId }
        },
      )

      const startOut = traced.result.startRes as {
        status: string
        suspendPayload?: RecipeSuspendPayload
        result?: unknown
        error?: unknown
      }
      const traceId = traced.traceId ?? traced.result.traceId
      const rawSuspendPayload = ctx.pendingSuspendPayload ?? startOut.suspendPayload
      if (startOut.status === 'suspended' && rawSuspendPayload) {
        const suspendPayload: RecipeSuspendPayload = {
          ...rawSuspendPayload,
          ...(traceId ? { langfuseTraceId: traceId } : {}),
        }
        record.summary = {
          ...record.summary,
          status: 'suspended',
          ...(traceId ? { langfuseTraceId: traceId } : {}),
          suspendPayload,
        }
        onEvent?.({
          type: 'suspended',
          runId,
          runKind: 'recipe',
          suspendPayload,
        })
      } else {
        record.summary = {
          ...record.summary,
          status: startOut.status === 'success' ? 'completed' : 'failed',
          ...(traceId ? { langfuseTraceId: traceId } : {}),
          finalResult: startOut.result,
          ...(startOut.error ? { error: String(startOut.error) } : {}),
        }
        this.recipeContexts.delete(runId)
        rmSync(tempRoot, { recursive: true, force: true })
      }
      return record.summary
    } catch (err) {
      this.recipeContexts.delete(runId)
      rmSync(tempRoot, { recursive: true, force: true })
      const msg = err instanceof Error ? err.message : String(err)
      record.summary = {
        ...record.summary,
        status: 'failed',
        error: msg,
      }
      onEvent?.({ type: 'error', runId, error: msg })
      throw err
    }
  }

  async resumeRun(
    runId: string,
    resumeData: ResumeStudioRunInput,
  ): Promise<ManagedStudioRunSummary> {
    const record = this.runs.get(runId)
    if (!record) {
      throw new Error(`Unknown Studio runId: ${runId}`)
    }
    if (record.summary.status !== 'suspended' || !record.mastraRun) {
      throw new Error(
        `Run ${runId} is not suspended (status=${record.summary.status})`,
      )
    }

    const stepId =
      record.summary.runKind === 'author'
        ? 'editorial_approval'
        : 'approve_recipe_registration'

    const resumed = await record.mastraRun.resume({
      step: stepId,
      resumeData,
    })

    const resultObj = resumed.result as
      | {
          approved?: boolean
          committedFiles?: readonly string[]
        }
      | undefined
    const approved = Boolean(resultObj?.approved)

    record.summary = {
      ...record.summary,
      status: approved ? 'completed' : 'rejected',
      committedFiles: resultObj?.committedFiles ?? [],
      finalResult: resumed.result,
      ...(resumed.status === 'failed' && resumed.error
        ? { error: String(resumed.error) }
        : {}),
    }

    const listener =
      record.summary.runKind === 'author'
        ? this.authorContexts.get(runId)?.onEvent
        : this.recipeContexts.get(runId)?.onEvent
    listener?.({
      type: 'resumed',
      runId,
      runKind: record.summary.runKind,
      approved,
      result: resumed.result,
    })

    return record.summary
  }

  dispose(): void {
    for (const [runId, ctx] of this.authorContexts) {
      rmSync(ctx.tempRoot, { recursive: true, force: true })
      this.authorContexts.delete(runId)
    }
    for (const [runId, ctx] of this.recipeContexts) {
      rmSync(ctx.tempRoot, { recursive: true, force: true })
      this.recipeContexts.delete(runId)
    }
  }
}

export function createSpecOpsStudioRuntime(
  config: SpecOpsStudioConfig = {},
): SpecOpsStudioRuntime {
  return new SpecOpsStudioRuntime(config)
}
