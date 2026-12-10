/**
 * Production Mastra + Vercel AI SDK v7 Operational Studio Runtime.
 *
 * Unifies two HITL-capable Mastra workflows backed by OpenAI GPT-6 (`cost-first` default)
 * and `@langfuse/otel` generation + v3 score tracing:
 *  1. `authorDocument`: Dynamic recipe resolution -> `.dountil()` 4-gate authoring/escalation loop -> `suspend/resume` editorial gate.
 *  2. `createRecipe`: AI recipe drafting -> `.dountil()` `meta profile sync-marker` compile/audit loop -> sample scaffold + `meta check --strict` -> `suspend/resume` registry gate.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { Mastra } from '@mastra/core'
import { InMemoryStore } from '@mastra/core/storage'
import { stageIsolatedWorkspace, type AuthoringBenchTask } from '../../spec-ops/authoring-bench.js'
import {
  type AuthoringTurnMessage,
  buildCaseInitialModelMessages,
  type EvalAttemptReport,
  filterCases,
  type MockModelInvoker,
  resolveRoutingPlan,
} from './authoring-eval-core.js'
import { buildAuthorWorkflowSteps, buildFreeformAuthorTask, stageStudioWorkspace } from './author-workflow.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import { createNoopLangfuseTelemetry, type LangfuseTelemetrySession } from './langfuse-telemetry.js'
import { inspectWorkspaceGraph } from './missing-link-gate.js'
import {
  type AuthoringCriticality,
  type AuthoringQualityMode,
  type AuthoringTaskStage,
  type ReasoningEffortLevel,
} from './model-routing.js'
import { buildRecipeWorkflowSteps } from './recipe-workflow.js'
import {
  DEFAULT_SPEC_OPS_DIR,
  inspectWorkspaceRecipes,
  type RecipeAssignmentBundle,
  resolveRecipeModelSteps,
  type WorkspaceRecipeCatalog,
} from './recipe-studio.js'
import type { StudioPersistedRunRecord, StudioStorageBackend } from './studio-storage.js'
import {
  type AuthorExecutionContext,
  type AuthorSuspendPayload,
  type ManagedRunRecord,
  type ManagedStudioRunSummary,
  type MockRecipeInvoker,
  type RecipeExecutionContext,
  type RecipeSuspendPayload,
  type ResumeStudioRunInput,
  type SpecOpsStudioConfig,
  type StartAuthorRunInput,
  type StartRecipeRunInput,
  type StudioEventListener,
} from './studio-workflow-types.js'
import {
  createWorkspaceDescriptorMap,
  type StudioWorkspaceDescriptor,
  type StudioWorkspaceId,
  type WorkspaceGradingStrategy,
} from './workspace-registry.js'

export { invokeVercelAiSdkRecipeDraft } from './recipe-workflow.js'
export {
  type AuthorSuspendPayload,
  type FilePreview,
  type ManagedStudioRunSummary,
  type MockRecipeInvoker,
  type RecipeMockInvokeParams,
  type RecipeSuspendPayload,
  type ResumeStudioRunInput,
  type SpecOpsStudioConfig,
  type StartAuthorRunInput,
  type StartRecipeRunInput,
  type StudioEventListener,
  type StudioProgressEvent,
} from './studio-workflow-types.js'
export {
  CHARACTER_BIBLE_DIR,
  EVIDENCE_FLOW_GRAPH_DIR,
  type StudioWorkspaceDescriptor,
  type StudioWorkspaceId,
} from './workspace-registry.js'

export class SpecOpsStudioRuntime {
  private readonly env?: EvalEnvironmentConfig
  private readonly telemetry: LangfuseTelemetrySession
  private readonly specOpsDir: string
  private readonly workspacesById: Map<string, StudioWorkspaceDescriptor>
  private readonly defaultQualityMode: AuthoringQualityMode
  private readonly mockAuthorInvoker?: MockModelInvoker
  private readonly mockRecipeInvoker?: MockRecipeInvoker
  private readonly hasExplicitStorage: boolean
  private studioStorage?: StudioStorageBackend
  private mastra: Mastra
  private readonly authorContexts = new Map<string, AuthorExecutionContext>()
  private readonly recipeContexts = new Map<string, RecipeExecutionContext>()
  private readonly runs = new Map<string, ManagedRunRecord>()
  private readonly resumingRunIds = new Set<string>()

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
    this.studioStorage = config.studioStorage
    this.hasExplicitStorage = Boolean(config.storage || config.studioStorage)

    this.mastra = new Mastra({
      storage: config.storage ?? config.studioStorage?.mastraStore ?? new InMemoryStore(),
      workflows: {
        authorDocument: this.buildAuthorWorkflow(),
        createRecipe: this.buildRecipeWorkflow(),
      },
    })
  }

  getStudioStorage(): StudioStorageBackend | undefined {
    return this.studioStorage
  }

  configureStudioStorage(studioStorage: StudioStorageBackend): void {
    if (this.studioStorage === studioStorage) return
    if (this.hasExplicitStorage && this.studioStorage?.isPersistent) return
    this.studioStorage = studioStorage
    this.mastra = new Mastra({
      storage: studioStorage.mastraStore,
      workflows: {
        authorDocument: this.buildAuthorWorkflow(),
        createRecipe: this.buildRecipeWorkflow(),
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

  private persistedToStudioSummary(persisted: StudioPersistedRunRecord): ManagedStudioRunSummary {
    const snap = (persisted.contextSnapshot ?? {}) as Record<string, unknown>
    return {
      runId: persisted.runId,
      runKind: persisted.runKind === 'recipe' ? 'recipe' : 'author',
      status: persisted.status,
      createdAt: persisted.createdAt,
      qualityMode: (snap.qualityMode as AuthoringQualityMode | undefined) ?? this.defaultQualityMode,
      targetId: persisted.targetId ?? '',
      ...(typeof snap.traceId === 'string' ? { langfuseTraceId: snap.traceId } : {}),
      ...(Array.isArray(snap.committedFiles)
        ? { committedFiles: snap.committedFiles as string[] }
        : {}),
      ...(persisted.suspendPayload !== undefined
        ? { suspendPayload: persisted.suspendPayload as AuthorSuspendPayload | RecipeSuspendPayload }
        : {}),
      ...(persisted.finalResult !== undefined ? { finalResult: persisted.finalResult } : {}),
      ...(persisted.error !== undefined ? { error: persisted.error } : {}),
    }
  }

  async listRunsAsync(): Promise<readonly ManagedStudioRunSummary[]> {
    const merged = new Map<string, ManagedStudioRunSummary>()
    if (this.studioStorage) {
      const persisted = await this.studioStorage.listRuns()
      for (const rec of persisted) {
        if (rec.runKind === 'author' || rec.runKind === 'recipe') {
          merged.set(rec.runId, this.persistedToStudioSummary(rec))
        }
      }
    }
    for (const [runId, rec] of this.runs.entries()) {
      merged.set(runId, rec.summary)
    }
    return [...merged.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  }

  async getRunAsync(runId: string): Promise<ManagedStudioRunSummary | undefined> {
    const live = this.runs.get(runId)?.summary
    if (live) return live
    if (!this.studioStorage) return undefined
    const persisted = await this.studioStorage.getRun(runId)
    if (!persisted || (persisted.runKind !== 'author' && persisted.runKind !== 'recipe')) {
      return undefined
    }
    return this.persistedToStudioSummary(persisted)
  }

  private buildAuthorWorkflow() {
    return buildAuthorWorkflowSteps({
      authorContexts: this.authorContexts,
      telemetry: this.telemetry,
      env: this.env,
      mockAuthorInvoker: this.mockAuthorInvoker,
    }).workflow
  }

  private buildRecipeWorkflow() {
    return buildRecipeWorkflowSteps({
      recipeContexts: this.recipeContexts,
      telemetry: this.telemetry,
      env: this.env,
      mockRecipeInvoker: this.mockRecipeInvoker,
    }).workflow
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
      const mastraRun = await wf.createRun({ runId })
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
        await this.studioStorage?.upsertRun({
          runId,
          runKind: 'author',
          status: 'suspended',
          workspace: ctx.workspace,
          targetId: task.id,
          workflowId: 'authorDocument',
          suspendedStepPath: ['editorial_approval'],
          suspendPayload,
          stagedDir: ctx.stagedSpecOpsDir,
          tempRoot: ctx.tempRoot,
          contextSnapshot: {
            runKind: 'author',
            workspace: ctx.workspace,
            gradingStrategy: ctx.gradingStrategy,
            runId: ctx.runId,
            qualityMode: ctx.qualityMode,
            task: {
              id: ctx.task.id,
              title: ctx.task.title,
              stage: ctx.task.stage,
              criticality: ctx.task.criticality,
              prompt: ctx.task.prompt,
              contextFiles: [...ctx.task.contextFiles],
            },
            routingSteps: [...ctx.routingSteps],
            primaryModel: ctx.primaryModel,
            tempRoot: ctx.tempRoot,
            stagedSpecOpsDir: ctx.stagedSpecOpsDir,
            ...(ctx.targetCommitDir ? { targetCommitDir: ctx.targetCommitDir } : {}),
            attempts: [...ctx.attempts],
            ...(ctx.recipeBundle ? { recipeBundle: ctx.recipeBundle } : {}),
            ...(traceId ? { traceId } : {}),
            pendingSuspendPayload: suspendPayload,
          },
          createdAt,
          updatedAt: new Date().toISOString(),
        })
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
        await this.studioStorage?.upsertRun({
          runId,
          runKind: 'author',
          status: record.summary.status,
          workspace: ctx.workspace,
          targetId: task.id,
          workflowId: 'authorDocument',
          finalResult: startOut.result,
          ...(record.summary.error ? { error: record.summary.error } : {}),
          contextSnapshot: {
            qualityMode: ctx.qualityMode,
            ...(traceId ? { traceId } : {}),
          },
          createdAt,
          updatedAt: new Date().toISOString(),
        })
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
      await this.studioStorage?.upsertRun({
        runId,
        runKind: 'author',
        status: 'failed',
        workspace,
        targetId: task.id,
        workflowId: 'authorDocument',
        error: msg,
        contextSnapshot: { qualityMode },
        createdAt,
        updatedAt: new Date().toISOString(),
      })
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
      const mastraRun = await wf.createRun({ runId })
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
        await this.studioStorage?.upsertRun({
          runId,
          runKind: 'recipe',
          status: 'suspended',
          workspace: 'spec-ops',
          targetId: input.recipeId,
          workflowId: 'createRecipe',
          suspendedStepPath: ['approve_recipe_registration'],
          suspendPayload,
          stagedDir: ctx.stagedSpecOpsDir,
          tempRoot: ctx.tempRoot,
          contextSnapshot: {
            runKind: 'recipe',
            runId: ctx.runId,
            recipeId: ctx.recipeId,
            domainDescription: ctx.domainDescription,
            qualityMode: ctx.qualityMode,
            steps: [...ctx.steps],
            tempRoot: ctx.tempRoot,
            stagedSpecOpsDir: ctx.stagedSpecOpsDir,
            updateTtscDoc: ctx.updateTtscDoc,
            ...(ctx.targetCommitDir ? { targetCommitDir: ctx.targetCommitDir } : {}),
            previousErrors: [...ctx.previousErrors],
            ...(ctx.lastGeneration ? { lastGeneration: ctx.lastGeneration } : {}),
            lastCompileFiles: [...ctx.lastCompileFiles],
            ...(ctx.lastSampleCheck ? { lastSampleCheck: ctx.lastSampleCheck } : {}),
            attemptsUsed: ctx.attemptsUsed,
            finalModel: ctx.finalModel,
            ...(traceId ? { traceId } : {}),
            pendingSuspendPayload: suspendPayload,
          },
          createdAt,
          updatedAt: new Date().toISOString(),
        })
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
        await this.studioStorage?.upsertRun({
          runId,
          runKind: 'recipe',
          status: record.summary.status,
          workspace: 'spec-ops',
          targetId: input.recipeId,
          workflowId: 'createRecipe',
          finalResult: startOut.result,
          ...(record.summary.error ? { error: record.summary.error } : {}),
          contextSnapshot: {
            qualityMode: ctx.qualityMode,
            ...(traceId ? { traceId } : {}),
          },
          createdAt,
          updatedAt: new Date().toISOString(),
        })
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
      await this.studioStorage?.upsertRun({
        runId,
        runKind: 'recipe',
        status: 'failed',
        workspace: 'spec-ops',
        targetId: input.recipeId,
        workflowId: 'createRecipe',
        error: msg,
        contextSnapshot: { qualityMode },
        createdAt,
        updatedAt: new Date().toISOString(),
      })
      onEvent?.({ type: 'error', runId, error: msg })
      throw err
    }
  }

  async resumeRun(
    runId: string,
    resumeData: ResumeStudioRunInput,
  ): Promise<ManagedStudioRunSummary> {
    if (this.resumingRunIds.has(runId)) {
      throw new Error(`Run ${runId} is not suspended (status=resuming)`)
    }
    this.resumingRunIds.add(runId)
    try {
      return await this.resumeRunInternal(runId, resumeData)
    } finally {
      this.resumingRunIds.delete(runId)
    }
  }

  private async resumeRunInternal(
    runId: string,
    resumeData: ResumeStudioRunInput,
  ): Promise<ManagedStudioRunSummary> {
    let record = this.runs.get(runId)
    let persistedWorkspace: string | undefined

    if (!record && this.studioStorage) {
      const persisted = await this.studioStorage.getRun(runId)
      if (persisted && (persisted.runKind === 'author' || persisted.runKind === 'recipe')) {
        if (persisted.status !== 'suspended') {
          throw new Error(
            `Run ${runId} is not suspended (status=${persisted.status})`,
          )
        }
        persistedWorkspace = persisted.workspace
        const snap = (persisted.contextSnapshot ?? {}) as Record<string, unknown>

        if (persisted.runKind === 'author') {
          const stagedSpecOpsDir =
            (snap.stagedSpecOpsDir as string | undefined) ?? persisted.stagedDir ?? ''
          if (!stagedSpecOpsDir || !existsSync(stagedSpecOpsDir)) {
            const staleMsg = `Staged workspace directory for run '${runId}' no longer exists (${stagedSpecOpsDir || '<unset>'}).`
            await this.studioStorage.upsertRun({
              ...persisted,
              status: 'failed',
              error: staleMsg,
              updatedAt: new Date().toISOString(),
            })
            throw new Error(staleMsg)
          }
          const taskSnap = snap.task as {
            id: string
            title: string
            stage: AuthoringTaskStage
            criticality: AuthoringCriticality
            prompt: string
            contextFiles: string[]
          }
          const ctx: AuthorExecutionContext = {
            runKind: 'author',
            workspace: (snap.workspace as StudioWorkspaceId | undefined) ?? persisted.workspace,
            gradingStrategy:
              (snap.gradingStrategy as WorkspaceGradingStrategy | undefined) ?? 'spec-ops-4gate',
            runId: persisted.runId,
            qualityMode:
              (snap.qualityMode as AuthoringQualityMode | undefined) ?? this.defaultQualityMode,
            task: {
              id: taskSnap.id,
              title: taskSnap.title,
              stage: taskSnap.stage,
              criticality: taskSnap.criticality,
              prompt: taskSnap.prompt,
              contextFiles: taskSnap.contextFiles ?? [],
              verifyTask: () => ({ ok: true, codes: [], diagnostics: [] }),
            },
            routingSteps: (snap.routingSteps as AuthorExecutionContext['routingSteps']) ?? [],
            primaryModel: (snap.primaryModel as string | undefined) ?? 'gpt-6-luna',
            messages: [],
            tempRoot: (snap.tempRoot as string | undefined) ?? persisted.tempRoot ?? '',
            stagedSpecOpsDir,
            ...(typeof snap.targetCommitDir === 'string'
              ? { targetCommitDir: snap.targetCommitDir }
              : {}),
            attempts: (snap.attempts as EvalAttemptReport[] | undefined) ?? [],
            ...(snap.recipeBundle
              ? { recipeBundle: snap.recipeBundle as RecipeAssignmentBundle }
              : {}),
            ...(typeof snap.traceId === 'string' ? { traceId: snap.traceId } : {}),
            ...(snap.pendingSuspendPayload
              ? { pendingSuspendPayload: snap.pendingSuspendPayload as AuthorSuspendPayload }
              : {}),
          }
          this.authorContexts.set(runId, ctx)
          const wf = this.mastra.getWorkflow('authorDocument')
          const mastraRun = await wf.createRun({ runId })
          record = {
            summary: this.persistedToStudioSummary(persisted),
            mastraRun: mastraRun as ManagedRunRecord['mastraRun'],
            tempRoot: ctx.tempRoot,
          }
          this.runs.set(runId, record)
        } else {
          const stagedSpecOpsDir =
            (snap.stagedSpecOpsDir as string | undefined) ?? persisted.stagedDir ?? ''
          const tempRoot = (snap.tempRoot as string | undefined) ?? persisted.tempRoot ?? ''
          if (!stagedSpecOpsDir || !existsSync(stagedSpecOpsDir)) {
            const staleMsg = `Staged workspace directory for recipe run '${runId}' no longer exists (${stagedSpecOpsDir || '<unset>'}).`
            await this.studioStorage.upsertRun({
              ...persisted,
              status: 'failed',
              error: staleMsg,
              updatedAt: new Date().toISOString(),
            })
            throw new Error(staleMsg)
          }
          const catalog = inspectWorkspaceRecipes(stagedSpecOpsDir)
          const ctx: RecipeExecutionContext = {
            runKind: 'recipe',
            runId: persisted.runId,
            recipeId: (snap.recipeId as string | undefined) ?? persisted.targetId ?? '',
            domainDescription: (snap.domainDescription as string | undefined) ?? '',
            qualityMode:
              (snap.qualityMode as AuthoringQualityMode | undefined) ?? this.defaultQualityMode,
            steps: (snap.steps as RecipeExecutionContext['steps']) ?? [],
            catalog,
            tempRoot,
            stagedSpecOpsDir,
            updateTtscDoc: Boolean(snap.updateTtscDoc),
            ...(typeof snap.targetCommitDir === 'string'
              ? { targetCommitDir: snap.targetCommitDir }
              : {}),
            previousErrors: (snap.previousErrors as string[] | undefined) ?? [],
            ...(snap.lastGeneration
              ? { lastGeneration: snap.lastGeneration as RecipeExecutionContext['lastGeneration'] }
              : {}),
            lastCompileFiles:
              (snap.lastCompileFiles as readonly { readonly relPath: string }[] | undefined) ?? [],
            ...(snap.lastSampleCheck
              ? { lastSampleCheck: snap.lastSampleCheck as RecipeExecutionContext['lastSampleCheck'] }
              : {}),
            attemptsUsed: (snap.attemptsUsed as number | undefined) ?? 0,
            finalModel: (snap.finalModel as string | undefined) ?? 'gpt-6-luna',
            ...(typeof snap.traceId === 'string' ? { traceId: snap.traceId } : {}),
            ...(snap.pendingSuspendPayload
              ? { pendingSuspendPayload: snap.pendingSuspendPayload as RecipeSuspendPayload }
              : {}),
          }
          this.recipeContexts.set(runId, ctx)
          const wf = this.mastra.getWorkflow('createRecipe')
          const mastraRun = await wf.createRun({ runId })
          record = {
            summary: this.persistedToStudioSummary(persisted),
            mastraRun: mastraRun as ManagedRunRecord['mastraRun'],
            tempRoot,
          }
          this.runs.set(runId, record)
        }
      }
    }

    if (!record) {
      throw new Error(`Unknown Studio runId: ${runId}`)
    }
    if (record.summary.status !== 'suspended' || !record.mastraRun) {
      throw new Error(
        `Run ${runId} is not suspended (status=${record.summary.status})`,
      )
    }

    const listener =
      record.summary.runKind === 'author'
        ? this.authorContexts.get(runId)?.onEvent
        : this.recipeContexts.get(runId)?.onEvent
    const workspaceForRecord =
      persistedWorkspace ??
      (record.summary.runKind === 'author'
        ? (this.authorContexts.get(runId)?.workspace ?? 'spec-ops')
        : 'spec-ops')

    const stepId =
      record.summary.runKind === 'author'
        ? 'editorial_approval'
        : 'approve_recipe_registration'

    let resumed: Awaited<ReturnType<NonNullable<ManagedRunRecord['mastraRun']>['resume']>>
    try {
      resumed = await record.mastraRun.resume({
        step: stepId,
        resumeData,
      })
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      record.summary = {
        ...record.summary,
        status: 'failed',
        error: errMsg,
      }
      await this.studioStorage?.upsertRun({
        runId,
        runKind: record.summary.runKind,
        status: 'failed',
        workspace: workspaceForRecord,
        targetId: record.summary.targetId,
        workflowId: record.summary.runKind === 'author' ? 'authorDocument' : 'createRecipe',
        error: errMsg,
        createdAt: record.summary.createdAt,
        updatedAt: new Date().toISOString(),
      })
      throw err
    }

    const resultObj = resumed.result as
      | {
          approved?: boolean
          committedFiles?: readonly string[]
        }
      | undefined
    const approved = Boolean(resultObj?.approved)

    record.summary = {
      ...record.summary,
      status: resumed.status === 'failed' ? 'failed' : approved ? 'completed' : 'rejected',
      committedFiles: resultObj?.committedFiles ?? [],
      finalResult: resumed.result,
      ...(resumed.status === 'failed' && resumed.error
        ? { error: String(resumed.error) }
        : {}),
    }

    await this.studioStorage?.upsertRun({
      runId,
      runKind: record.summary.runKind,
      status: record.summary.status,
      workspace: workspaceForRecord,
      targetId: record.summary.targetId,
      workflowId: record.summary.runKind === 'author' ? 'authorDocument' : 'createRecipe',
      finalResult: resumed.result,
      ...(record.summary.error ? { error: record.summary.error } : {}),
      contextSnapshot: {
        qualityMode: record.summary.qualityMode,
        ...(record.summary.langfuseTraceId ? { traceId: record.summary.langfuseTraceId } : {}),
        committedFiles: record.summary.committedFiles ?? [],
      },
      createdAt: record.summary.createdAt,
      updatedAt: new Date().toISOString(),
    })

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
    const keepSuspendedTemp = Boolean(this.studioStorage?.isPersistent)
    for (const [runId, ctx] of this.authorContexts) {
      const status = this.runs.get(runId)?.summary.status
      if (!(keepSuspendedTemp && status === 'suspended')) {
        rmSync(ctx.tempRoot, { recursive: true, force: true })
      }
      this.authorContexts.delete(runId)
    }
    for (const [runId, ctx] of this.recipeContexts) {
      const status = this.runs.get(runId)?.summary.status
      if (!(keepSuspendedTemp && status === 'suspended')) {
        rmSync(ctx.tempRoot, { recursive: true, force: true })
      }
      this.recipeContexts.delete(runId)
    }
  }
}

export function createSpecOpsStudioRuntime(
  config: SpecOpsStudioConfig = {},
): SpecOpsStudioRuntime {
  return new SpecOpsStudioRuntime(config)
}
