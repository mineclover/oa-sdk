/**
 * Mastra Multi-Stage DAG Compiler (`compileProcedureToMastraWorkflow`) & `ProcedureDagRuntime`.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Mastra } from '@mastra/core'
import { RequestContext } from '@mastra/core/request-context'
import { InMemoryStore, type MastraCompositeStore } from '@mastra/core/storage'
import { createStep, createWorkflow } from '@mastra/core/workflows'
import { z } from 'zod'
import type { SpecVaultManager } from '../../../../packages/authoring-kit/src/vault/index.js'
import {
  type DagRuntimeServices,
  type DagStageSummary,
  DagStageSummaryZodSchema,
  DagTokenSchema,
  type ManagedProcedureDagRun,
  type ProcedureDagFinalResult,
  ProcedureDagFinalResultZodSchema,
  type ProcedureDagRuntimeConfig,
  type ProcedureDagState,
  ProcedureDagStateSchema,
  type ResumeProcedureDagServiceOverrides,
  type StartProcedureDagRequest,
} from './dag-schemas.js'
import {
  buildStageExecutionStep,
  buildStageSkipStep,
  collectFilesRecursive,
  evaluateStageBranchCondition,
  getDagServices,
} from './dag-stage-executors.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import {
  computeFileTransferSeal,
  extractMarkdownSectionsForSealing,
  sealMdMetaDocument,
} from './hash-spec-v1.js'
import {
  createNoopLangfuseTelemetry,
  type LangfuseTelemetrySession,
} from './langfuse-telemetry.js'
import {
  defaultMetaPlatformAdapter,
  type MetaPlatformAdapter,
} from './meta-platform-adapter.js'
import { evaluateMissingLinkGate } from './missing-link-gate.js'
import { type AuthoringQualityMode, resolveModelLadder } from './model-routing.js'
import {
  computeTopologicalStrata,
  discoverWorkspaceBlueprints,
  loadProcedureBlueprint,
  type ProcedureBlueprint,
  type SlotFillPatchProposal,
  validateProcedureBlueprint,
} from './procedure-blueprint.js'
import {
  createDefaultPromptPackRegistry,
  type PromptPackRegistry,
} from './prompt-pack.js'
import {
  inspectWorkspaceRecipes,
  type WorkspaceRecipeCatalog,
} from './recipe-studio.js'
import {
  copySafeProcedureArtifactsToTarget,
  stageWorkspaceCopy,
} from './slot-fill-apply.js'
import { type MockSlotFillInvoker } from './slot-fill-prompt.js'
import {
  type ProcedureStageResumeInput,
  type ProcedureStageSuspendPayload,
  type ProcedureStreamEvent,
} from './slot-fill-schemas.js'
import { unwrapSuspendedPayload } from './slot-filler-workflow.js'
import type {
  StudioPersistedRunRecord,
  StudioStorageBackend,
} from './studio-storage.js'
import {
  type AgentDelegationBridge,
  assertSafeArtifactIsolationPath,
  type CorrelationEnvelope,
  type PmDomainEngineBridge,
} from './transport-executors.js'
import { createWorkspaceDirMap, type StudioWorkspaceId } from './workspace-registry.js'

/**
 * Compiles any validated `ProcedureBlueprint` into a native upstream Mastra `Workflow`:
 *   - 1-stage stratum -> `.then(...)` (or `.branch([[run, step], [skip, skipStep]])` when `condition` set)
 *   - N-stage stratum -> `.parallel([...steps]).then(mergeStratumStep)`
 */
export function compileProcedureToMastraWorkflow(params: {
  readonly blueprint: ProcedureBlueprint
  readonly catalog?: WorkspaceRecipeCatalog
}) {
  const validation = validateProcedureBlueprint(params.blueprint, params.catalog)
  if (!validation.valid) {
    throw new Error(
      `Cannot compile invalid blueprint '${params.blueprint.id}': ${validation.diagnostics.map((d) => d.message).join('; ')}`,
    )
  }

  const blueprint = validation.blueprint!
  const strata = computeTopologicalStrata(blueprint)
  const stageById = new Map(blueprint.stages.map((s) => [s.id, s]))

  const prepareDagStep = createStep({
    id: 'prepare_dag_run',
    inputSchema: z.object({ runId: z.string() }),
    outputSchema: DagTokenSchema,
    stateSchema: ProcedureDagStateSchema,
    execute: async ({ inputData, state, requestContext }) => {
      const svc = getDagServices(requestContext as never)
      svc.onEvent?.({
        type: 'dag-start',
        runId: inputData.runId,
        blueprintId: blueprint.id,
        strata,
      })
      return {
        runId: inputData.runId,
        completedStageIds: [...state.completedStageIds],
        skippedStageIds: [...state.skippedStageIds],
        touchedFiles: [...state.touchedFiles],
        allPassed: true,
      }
    },
  })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let chain: any = createWorkflow({
    id: `procedure-dag-${blueprint.id}`,
    inputSchema: z.object({ runId: z.string() }),
    outputSchema: ProcedureDagFinalResultZodSchema,
    stateSchema: ProcedureDagStateSchema,
  }).then(prepareDagStep)

  strata.forEach((stratum, stratumIndex) => {
    const mergeStep = createStep({
      id: `merge_stratum_${stratumIndex + 1}`,
      inputSchema: z.record(z.string(), DagStageSummaryZodSchema.optional()),
      outputSchema: DagTokenSchema,
      stateSchema: ProcedureDagStateSchema,
      execute: async ({ inputData, state, setState }) => {
        const nextCompleted = [...state.completedStageIds]
        const nextSkipped = [...state.skippedStageIds]
        const nextTouched = new Set<string>(state.touchedFiles)
        const nextSummaries: Record<string, DagStageSummary> = { ...state.stageSummaries }
        const nextOutputs: Record<string, unknown> = { ...state.stageOutputs }

        for (const summary of Object.values(inputData)) {
          if (!summary) continue
          nextSummaries[summary.stageId] = summary
          if (summary.stageOutput !== undefined) {
            nextOutputs[summary.stageId] = summary.stageOutput
          }
          if (summary.status === 'skipped') {
            if (!nextSkipped.includes(summary.stageId)) nextSkipped.push(summary.stageId)
          } else {
            if (!nextCompleted.includes(summary.stageId)) nextCompleted.push(summary.stageId)
          }
          for (const f of summary.touchedFiles) {
            nextTouched.add(f)
          }
        }

        const touchedSorted = Array.from(nextTouched).sort()
        const allPassed = Object.values(nextSummaries).every((s) => s.passed && s.approved)

        await setState({
          ...state,
          completedStageIds: nextCompleted,
          skippedStageIds: nextSkipped,
          touchedFiles: touchedSorted,
          stageSummaries: nextSummaries,
          stageOutputs: nextOutputs,
        })

        return {
          runId: state.runId,
          completedStageIds: nextCompleted,
          skippedStageIds: nextSkipped,
          touchedFiles: touchedSorted,
          allPassed,
        }
      },
    })

    if (stratum.length > 1) {
      const parallelSteps = stratum.map((stageId) =>
        buildStageExecutionStep(stageById.get(stageId)!, strata),
      )
      chain = chain.parallel(parallelSteps).then(mergeStep)
      return
    }

    const stage = stageById.get(stratum[0]!)!
    const execStep = buildStageExecutionStep(stage, strata)

    if (stage.condition) {
      const skipStep = buildStageSkipStep(stage)
      chain = chain
        .branch([
          [
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            async ({ state, requestContext }: any) =>
              evaluateStageBranchCondition({
                stage,
                state,
                svc: getDagServices(requestContext as never),
              }),
            execStep,
          ],
          [
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            async ({ state, requestContext }: any) =>
              !evaluateStageBranchCondition({
                stage,
                state,
                svc: getDagServices(requestContext as never),
              }),
            skipStep,
          ],
        ])
        .then(mergeStep)
      return
    }

    const wrapSingleStep = createStep({
      id: `commit_stage_${stage.id}`,
      inputSchema: DagStageSummaryZodSchema,
      outputSchema: DagTokenSchema,
      stateSchema: ProcedureDagStateSchema,
      execute: async ({ inputData: summary, state, setState }) => {
        const nextCompleted = [...state.completedStageIds]
        const nextSkipped = [...state.skippedStageIds]
        const nextTouched = new Set<string>(state.touchedFiles)
        const nextSummaries: Record<string, DagStageSummary> = {
          ...state.stageSummaries,
          [summary.stageId]: summary,
        }
        const nextOutputs: Record<string, unknown> = {
          ...state.stageOutputs,
          ...(summary.stageOutput !== undefined ? { [summary.stageId]: summary.stageOutput } : {}),
        }
        if (summary.status === 'skipped') {
          if (!nextSkipped.includes(summary.stageId)) nextSkipped.push(summary.stageId)
        } else {
          if (!nextCompleted.includes(summary.stageId)) nextCompleted.push(summary.stageId)
        }
        for (const f of summary.touchedFiles) {
          nextTouched.add(f)
        }
        const touchedSorted = Array.from(nextTouched).sort()
        const allPassed = Object.values(nextSummaries).every((s) => s.passed && s.approved)

        await setState({
          ...state,
          completedStageIds: nextCompleted,
          skippedStageIds: nextSkipped,
          touchedFiles: touchedSorted,
          stageSummaries: nextSummaries,
          stageOutputs: nextOutputs,
        })

        return {
          runId: state.runId,
          completedStageIds: nextCompleted,
          skippedStageIds: nextSkipped,
          touchedFiles: touchedSorted,
          allPassed,
        }
      },
    })

    chain = chain.then(execStep).then(wrapSingleStep)
  })

  const finalizeDagStep = createStep({
    id: 'finalize_dag_commit',
    inputSchema: DagTokenSchema,
    outputSchema: ProcedureDagFinalResultZodSchema,
    stateSchema: ProcedureDagStateSchema,
    execute: async ({ inputData, state, requestContext }) => {
      const svc = getDagServices(requestContext as never)
      const hasSlotFillStage = svc.blueprint.stages.some(
        (s) => (s.stageKind ?? 'slot-fill') === 'slot-fill',
      )
      const globalGate = hasSlotFillStage
        ? evaluateMissingLinkGate({
            workspaceDir: state.stagedDir,
            docsSubdir: svc.blueprint.platform.docsSubdir,
            schemasRelPath: svc.blueprint.platform.schemasRelPath,
            profileRelPath: svc.blueprint.platform.profileRelPath,
            adapter: svc.adapter,
          })
        : { passed: true }
      const summaries = Object.values(state.stageSummaries)
      const allPassed =
        inputData.allPassed &&
        summaries.every((s) => s.passed && s.approved) &&
        globalGate.passed
      const touched = [...state.touchedFiles].sort()

      try {
        const stagedSlotFiles = touched.filter((f) => !f.startsWith('artifacts/'))
        const committedFiles =
          allPassed && state.commitToTarget && stagedSlotFiles.length > 0
            ? copySafeProcedureArtifactsToTarget(
                state.stagedDir,
                state.targetWorkspaceDir,
                stagedSlotFiles,
              )
            : []
        if (committedFiles.length > 0) {
          svc.adapter.invalidateWorkspace?.(state.targetWorkspaceDir)
        }

        const transferSeals: Record<string, string> = {}
        const sectionHashesByFile: Record<
          string,
          { doc_seal: string; sections: { id: string; title: string; hash: string }[] }
        > = {}

        const sealArtifactFile = (key: string, absPath: string) => {
          if (!existsSync(absPath) || !statSync(absPath).isFile()) return
          transferSeals[key] = computeFileTransferSeal(absPath)
          if (key.endsWith('.md')) {
            const md = readFileSync(absPath, 'utf8')
            const sealed = sealMdMetaDocument(extractMarkdownSectionsForSealing(md))
            sectionHashesByFile[key] = {
              doc_seal: sealed.doc_seal,
              sections: sealed.sections,
            }
          }
        }

        for (const rel of touched) {
          if (rel.startsWith('artifacts/')) {
            sealArtifactFile(rel, join(state.artifactDir, rel.slice('artifacts/'.length)))
          } else if (rel.startsWith('/')) {
            sealArtifactFile(rel, rel)
          } else {
            sealArtifactFile(rel, join(state.stagedDir, rel))
          }
        }
        for (const relArtifact of collectFilesRecursive(state.artifactDir)) {
          sealArtifactFile(`artifacts/${relArtifact}`, join(state.artifactDir, relArtifact))
        }

        let vaultCommitId: string | undefined
        let vaultBranch: string | undefined
        let vaultRemoteSync:
          | Array<{
              remote: string
              action: string
              status: string
              localCommitId: string | null
              remoteCommitId: string | null
              uploadedBlobs: number
              downloadedBlobs: number
              uploadedCommits: number
              downloadedCommits: number
              detail?: string
            }>
          | undefined

        if (allPassed && state.commitToTarget && svc.vault) {
          const targetBranch = svc.vaultBranch ?? 'main'
          const draftCommitId = await svc.vault.resolveCommitId(`draft/${state.runId}`)
          const vaultRes = await svc.vault.commitWorkspace({
            message: `DAG run ${state.runId} (${state.blueprintId}) approved`,
            branch: targetBranch,
            source: 'dag-runtime',
            runId: state.runId,
            ...(state.traceId ? { langfuseTraceId: state.traceId } : {}),
            ...(svc.vaultTspEntrypoint ? { tspEntrypoint: svc.vaultTspEntrypoint } : {}),
            ...(draftCommitId ? { extraParents: [draftCommitId] } : {}),
          })
          vaultCommitId = vaultRes.commit.commitId
          vaultBranch = vaultRes.commit.branch
          vaultRemoteSync = vaultRes.remoteOutcomes.map((o) => ({
            remote: o.remote,
            action: o.action,
            status: o.status,
            localCommitId: o.localCommitId,
            remoteCommitId: o.remoteCommitId,
            uploadedBlobs: o.uploadedBlobs,
            downloadedBlobs: o.downloadedBlobs,
            uploadedCommits: o.uploadedCommits,
            downloadedCommits: o.downloadedCommits,
            ...(o.detail !== undefined ? { detail: o.detail } : {}),
          }))
        }

        return {
          runId: state.runId,
          blueprintId: state.blueprintId,
          strata: strata.map((level) => [...level]),
          completedStageIds: [...state.completedStageIds],
          skippedStageIds: [...state.skippedStageIds],
          approved: allPassed,
          passed: allPassed,
          committedFiles,
          touchedFiles: touched,
          stageSummaries: state.stageSummaries,
          stageOutputs: state.stageOutputs,
          ...(state.correlation ? { correlation: state.correlation } : {}),
          transferSeals,
          sectionHashesByFile,
          ...(state.traceId ? { langfuseTraceId: state.traceId } : {}),
          ...(vaultCommitId ? { vaultCommitId } : {}),
          ...(vaultBranch ? { vaultBranch } : {}),
          ...(vaultRemoteSync ? { vaultRemoteSync } : {}),
        }
      } finally {
        if (state.tempRoot) {
          rmSync(state.tempRoot, { recursive: true, force: true })
        }
      }
    },
  })

  const workflow = chain.then(finalizeDagStep).commit()
  return {
    workflow,
    blueprint,
    strata,
  }
}

export class ProcedureDagRuntime {
  private readonly env?: EvalEnvironmentConfig
  private readonly telemetry: LangfuseTelemetrySession
  private readonly defaultQualityMode: AuthoringQualityMode
  private readonly mockSlotFiller?: MockSlotFillInvoker
  private readonly adapter: MetaPlatformAdapter
  private readonly promptRegistryOverride?: PromptPackRegistry
  private readonly workspaceDirs: Readonly<Record<string, string>>
  private readonly hasExplicitStorage: boolean
  private studioStorage?: StudioStorageBackend
  private storage: MastraCompositeStore
  private readonly agentBridge?: AgentDelegationBridge
  private readonly cliBinaryPaths?: Readonly<Record<string, string>>
  private readonly mcpServerPaths?: Readonly<Record<string, string>>
  private readonly pmBridge?: PmDomainEngineBridge
  private readonly pmProducer?: DagRuntimeServices['pmProducer']
  private vault?: SpecVaultManager
  private readonly vaultBranch?: string
  private readonly vaultTspEntrypoint?: string
  private readonly runs = new Map<string, ManagedProcedureDagRun>()
  private readonly resumingRunIds = new Set<string>()

  constructor(config: ProcedureDagRuntimeConfig = {}) {
    this.env = config.env
    this.telemetry = config.telemetry ?? createNoopLangfuseTelemetry()
    this.defaultQualityMode = config.defaultQualityMode ?? 'cost-first'
    this.mockSlotFiller = config.mockSlotFiller
    this.adapter = config.adapter ?? defaultMetaPlatformAdapter
    this.promptRegistryOverride = config.promptRegistry
    this.workspaceDirs = createWorkspaceDirMap({
      workspaceDirs: config.workspaceDirs,
    })
    this.studioStorage = config.studioStorage
    this.hasExplicitStorage = Boolean(config.storage || config.studioStorage)
    this.storage = config.storage ?? config.studioStorage?.mastraStore ?? new InMemoryStore()
    this.agentBridge = config.agentBridge
    this.cliBinaryPaths = config.cliBinaryPaths
    this.mcpServerPaths = config.mcpServerPaths
    this.pmBridge = config.pmBridge
    this.pmProducer = config.pmProducer
    this.vault = config.vault
    this.vaultBranch = config.vaultBranch
    this.vaultTspEntrypoint = config.vaultTspEntrypoint
  }

  getStudioStorage(): StudioStorageBackend | undefined {
    return this.studioStorage
  }

  configureStudioStorage(studioStorage: StudioStorageBackend): void {
    if (this.studioStorage === studioStorage) return
    if (this.hasExplicitStorage && this.studioStorage?.isPersistent) return
    this.studioStorage = studioStorage
    this.storage = studioStorage.mastraStore
  }

  setVaultIfUnset(vault: SpecVaultManager): void {
    if (!this.vault) {
      this.vault = vault
    }
  }

  resolveWorkspaceDir(workspace: string = 'evidence-flow-graph'): string {
    const mapped = this.workspaceDirs[workspace as StudioWorkspaceId] ?? this.workspaceDirs[workspace]
    if (mapped) return mapped
    throw new Error(
      `Unknown workspace '${workspace}'. Registered workspaces: ${Object.keys(this.workspaceDirs).join(', ')}`,
    )
  }

  listPromptPacks(workspace: string = 'evidence-flow-graph') {
    const wsDir = this.resolveWorkspaceDir(workspace)
    const registry = this.promptRegistryOverride ?? createDefaultPromptPackRegistry(wsDir)
    return {
      workspace,
      workspaceDir: wsDir,
      packs: registry.listPacks(),
    }
  }

  getDagRun(runId: string): ManagedProcedureDagRun | undefined {
    return this.runs.get(runId)
  }

  private persistedToManagedDagRun(persisted: StudioPersistedRunRecord): ManagedProcedureDagRun {
    return {
      runId: persisted.runId,
      workspace: persisted.workspace,
      blueprintId: persisted.blueprintId ?? '',
      strata: persisted.strata ?? [],
      status: persisted.status === 'rejected' ? 'failed' : persisted.status,
      mastraRun: undefined,
      requestContext: new RequestContext(),
      ...(persisted.suspendedStepPath ? { suspendedStepPath: [...persisted.suspendedStepPath] } : {}),
      ...(persisted.suspendPayload !== undefined
        ? { suspendPayload: persisted.suspendPayload as ProcedureStageSuspendPayload }
        : {}),
      ...(persisted.finalResult !== undefined
        ? { finalResult: persisted.finalResult as ProcedureDagFinalResult }
        : {}),
      ...(persisted.stagedDir ? { stagedDir: persisted.stagedDir } : {}),
      ...(persisted.tempRoot ? { tempRoot: persisted.tempRoot } : {}),
      ...(persisted.vaultDraftCommitId ? { vaultDraftCommitId: persisted.vaultDraftCommitId } : {}),
      ...(persisted.vaultDraftBranch ? { vaultDraftBranch: persisted.vaultDraftBranch } : {}),
      ...(persisted.error ? { error: persisted.error } : {}),
      createdAt: persisted.createdAt,
    }
  }

  async getDagRunAsync(runId: string): Promise<ManagedProcedureDagRun | undefined> {
    const live = this.runs.get(runId)
    if (live) return live
    if (!this.studioStorage) return undefined
    const persisted = await this.studioStorage.getRun(runId)
    if (!persisted || persisted.runKind !== 'procedure-dag') return undefined
    return this.persistedToManagedDagRun(persisted)
  }

  listLiveDagRuns(): readonly ManagedProcedureDagRun[] {
    return [...this.runs.values()]
  }

  async listDagRunsAsync(): Promise<readonly ManagedProcedureDagRun[]> {
    const merged = new Map<string, ManagedProcedureDagRun>()
    if (this.studioStorage) {
      const persisted = await this.studioStorage.listRuns({ runKind: 'procedure-dag' })
      for (const rec of persisted) {
        merged.set(rec.runId, this.persistedToManagedDagRun(rec))
      }
    }
    for (const [runId, rec] of this.runs.entries()) {
      merged.set(runId, rec)
    }
    return [...merged.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  }

  private async publishDagTelemetryScores(params: {
    readonly traceId?: string
    readonly blueprintId: string
    readonly qualityMode: AuthoringQualityMode
    readonly result?: ProcedureDagFinalResult
    readonly suspendPayload?: ProcedureStageSuspendPayload
  }): Promise<void> {
    if (!params.traceId) return
    const summaries = params.result ? Object.values(params.result.stageSummaries) : []
    const allAttempts = summaries.flatMap((s) => s.attemptRecords)
    const firstAttempt = allAttempts[0] ?? params.suspendPayload?.attempts[0]
    const lastAttempt =
      allAttempts[allAttempts.length - 1] ??
      params.suspendPayload?.attempts[params.suspendPayload.attempts.length - 1]
    if (!lastAttempt) return

    const primaryModel = resolveModelLadder({
      stage: 'routine-spec-edit',
      criticality: 'standard',
      qualityOverride: params.qualityMode,
    }).primaryModel

    const finalPassed = params.result ? params.result.passed : Boolean(params.suspendPayload?.passed)
    const firstShotPassed = Boolean(
      firstAttempt &&
        firstAttempt.remainingOpenSlots === 0 &&
        firstAttempt.passedMissingLinkGate,
    )
    const totalDurationMs =
      allAttempts.length > 0
        ? allAttempts.reduce((sum, a) => sum + a.durationMs, 0)
        : (params.suspendPayload?.attempts.reduce((sum, a) => sum + a.durationMs, 0) ?? 0)

    await this.telemetry.recordTrialScores({
      traceId: params.traceId,
      framework: 'mastra',
      caseId: `${params.blueprintId}/dag`,
      primaryModel,
      finalModel: lastAttempt.model,
      firstShotPassed,
      finalPassed,
      escalated: allAttempts.some((a) => a.attempt > 1),
      attempts: Math.max(1, allAttempts.length || (params.suspendPayload?.attempts.length ?? 1)),
      totalDurationMs,
      lastGrade: {
        passed: finalPassed,
        metaCheckOk: finalPassed,
        ttscSyncOk: true,
        ttscAuditOk: true,
        taskChecksOk: finalPassed,
        failureCodes: finalPassed ? [] : ['DAG_INCOMPLETE'],
        diagnostics: [],
      },
    })
  }

  async startProcedureDag(
    request: StartProcedureDagRequest,
    onEvent?: (event: ProcedureStreamEvent) => void,
  ): Promise<ManagedProcedureDagRun> {
    const workspace = request.workspace ?? 'evidence-flow-graph'
    const targetWorkspaceDir = this.resolveWorkspaceDir(workspace)
    const inlineRequiresSlotFill = request.blueprint
      ? request.blueprint.stages.some((s) => (s.stageKind ?? 'slot-fill') === 'slot-fill')
      : true
    const catalog =
      request.blueprint &&
      !inlineRequiresSlotFill &&
      !existsSync(
        join(targetWorkspaceDir, request.blueprint.platform.profileRelPath ?? 'config/profile.json'),
      )
        ? undefined
        : inspectWorkspaceRecipes(
            targetWorkspaceDir,
            request.blueprint?.platform.profileRelPath
              ? { profileRelPath: request.blueprint.platform.profileRelPath }
              : undefined,
          )

    let blueprint: ProcedureBlueprint
    if (request.blueprint) {
      blueprint = request.blueprint
    } else {
      const discovered = discoverWorkspaceBlueprints(targetWorkspaceDir, catalog)
      const selected = request.blueprintId
        ? discovered.find((d) => d.blueprint.id === request.blueprintId)
        : discovered[0]
      if (!selected) {
        throw new Error(
          `No procedure blueprint${request.blueprintId ? ` '${request.blueprintId}'` : ''} found in '${workspace}'.`,
        )
      }
      blueprint = loadProcedureBlueprint(selected.filePath)
    }

    const compiled = compileProcedureToMastraWorkflow({ blueprint, catalog })
    const qualityMode = request.qualityMode ?? this.defaultQualityMode
    const hasSlotFillStage = compiled.blueprint.stages.some(
      (s) => (s.stageKind ?? 'slot-fill') === 'slot-fill',
    )
    const hasManual =
      request.manualProposalsByStage &&
      Object.values(request.manualProposalsByStage).some((arr) => arr.length > 0)
    if (hasSlotFillStage && !hasManual && !this.mockSlotFiller && !this.env?.openaiApiKey) {
      throw new Error(
        'OpenAI API key is required for automated DAG execution (set OPENAI_API_KEY in .env or pass mockSlotFiller / manualProposalsByStage).',
      )
    }

    const mastra = new Mastra({
      storage: this.storage,
      workflows: {
        dagWorkflow: compiled.workflow,
      },
    })

    const { tempRoot, stagedDir } = stageWorkspaceCopy(workspace, targetWorkspaceDir)
    const runId = request.correlation?.runId ?? `dag-${Date.now()}-${randomUUID().slice(0, 6)}`
    const artifactDir = request.artifactDir
      ? assertSafeArtifactIsolationPath(request.artifactDir)
      : join(tempRoot, 'artifacts')
    mkdirSync(artifactDir, { recursive: true })
    const promptRegistry =
      this.promptRegistryOverride ?? createDefaultPromptPackRegistry(targetWorkspaceDir)

    const effectiveVault = request.vault ?? this.vault
    const effectiveVaultBranch = request.vaultBranch ?? this.vaultBranch
    const effectiveVaultTspEntrypoint = request.vaultTspEntrypoint ?? this.vaultTspEntrypoint

    const effectivePmBridge = request.pmBridge ?? this.pmBridge
    const effectivePmProducer = request.pmProducer ?? this.pmProducer
    const effectiveAgentBridge = request.agentBridge ?? this.agentBridge
    const effectiveCliBinaryPaths = request.cliBinaryPaths ?? this.cliBinaryPaths
    const effectiveMcpServerPaths = request.mcpServerPaths ?? this.mcpServerPaths

    const dagServices: DagRuntimeServices = {
      blueprint: compiled.blueprint,
      catalog,
      adapter: this.adapter,
      promptRegistry,
      env: this.env,
      telemetry: this.telemetry,
      ...(effectiveVault ? { vault: effectiveVault } : {}),
      ...(effectiveVaultBranch ? { vaultBranch: effectiveVaultBranch } : {}),
      ...(effectiveVaultTspEntrypoint ? { vaultTspEntrypoint: effectiveVaultTspEntrypoint } : {}),
      mockSlotFiller: this.mockSlotFiller,
      manualProposalsByStage: request.manualProposalsByStage,
      pmBridge: effectivePmBridge,
      pmProducer: effectivePmProducer,
      agentBridge: effectiveAgentBridge,
      cliBinaryPaths: effectiveCliBinaryPaths,
      mcpServerPaths: effectiveMcpServerPaths,
      correlation: request.correlation,
      onEvent,
      preSuspendByStage: {},
      branchDecisionByStage: {},
    }

    const requestContext = new RequestContext<{ dagServices: DagRuntimeServices }>()
    requestContext.set('dagServices', dagServices)

    const workflow = mastra.getWorkflow('dagWorkflow')
    const mastraRun = await workflow.createRun({ runId })

    const managed: ManagedProcedureDagRun = {
      runId,
      workspace,
      blueprintId: compiled.blueprint.id,
      strata: compiled.strata,
      status: 'running',
      mastraRun,
      requestContext,
      stagedDir,
      tempRoot,
      ...(effectiveVault ? { vault: effectiveVault } : {}),
      ...(effectiveVaultBranch ? { vaultBranch: effectiveVaultBranch } : {}),
      ...(effectiveVaultTspEntrypoint ? { vaultTspEntrypoint: effectiveVaultTspEntrypoint } : {}),
      createdAt: new Date().toISOString(),
    }
    this.runs.set(runId, managed)

    try {
      const { result: execOutput, traceId } = await this.telemetry.runTracedTrial(
        {
          batchId: runId,
          framework: 'mastra',
          routingMode: 'tiered',
          qualityMode,
          caseId: `${compiled.blueprint.id}/dag`,
          category: 'procedure-dag',
          primaryModel: resolveModelLadder({
            stage: 'routine-spec-edit',
            criticality: 'standard',
            qualityOverride: qualityMode,
          }).primaryModel,
          label: `${compiled.blueprint.id}:dag`,
        },
        async (traceHandle) => {
          const capturedTraceId = traceHandle.getTraceId()
          const effectiveCorrelation: CorrelationEnvelope = request.correlation ?? {
            runId,
            workflowId: compiled.blueprint.id,
            processId: runId,
            ...(capturedTraceId ? { traceId: capturedTraceId } : {}),
          }
          const initialState: ProcedureDagState = {
            runId,
            workspace,
            blueprintId: compiled.blueprint.id,
            targetWorkspaceDir,
            stagedDir,
            artifactDir,
            tempRoot,
            commitToTarget: request.commitToTarget ?? false,
            qualityMode,
            activeTags: [...(request.activeTags ?? [])],
            completedStageIds: [],
            skippedStageIds: [],
            touchedFiles: [],
            stageSummaries: {},
            stageOutputs: {},
            correlation: effectiveCorrelation,
            ...(capturedTraceId ? { traceId: capturedTraceId } : {}),
          }
          return await mastraRun.start({
            inputData: { runId },
            initialState,
            requestContext,
            outputOptions: { includeState: true },
          })
        },
      )

      const execState = execOutput.state as ProcedureDagState | undefined
      const effectiveTraceId = traceId ?? execState?.traceId

      if (execOutput.status === 'suspended') {
        managed.status = 'suspended'
        managed.suspendedStepPath = execOutput.suspended?.[0]
        managed.suspendPayload = unwrapSuspendedPayload(execOutput)
        if (managed.vault && managed.stagedDir) {
          const draftRes = await managed.vault.commitWorkspace({
            workspaceDirOverride: managed.stagedDir,
            branch: `draft/${runId}`,
            message: `HITL draft checkpoint for ${runId} (${managed.suspendedStepPath?.join('/') ?? 'suspend'})`,
            source: 'hitl-draft',
            runId,
            ...(effectiveTraceId ? { langfuseTraceId: effectiveTraceId } : {}),
            ...(managed.vaultTspEntrypoint ? { tspEntrypoint: managed.vaultTspEntrypoint } : {}),
          })
          managed.vaultDraftCommitId = draftRes.commit.commitId
          managed.vaultDraftBranch = draftRes.commit.branch
        }
        await this.publishDagTelemetryScores({
          traceId: effectiveTraceId,
          blueprintId: compiled.blueprint.id,
          qualityMode,
          suspendPayload: managed.suspendPayload,
        })
      } else if (execOutput.status === 'success') {
        managed.status = 'completed'
        managed.finalResult = execOutput.result as ProcedureDagFinalResult
        await this.publishDagTelemetryScores({
          traceId: effectiveTraceId,
          blueprintId: compiled.blueprint.id,
          qualityMode,
          result: managed.finalResult,
        })
        onEvent?.({
          type: 'run-completed',
          result: managed.finalResult as unknown as Record<string, unknown>,
        })
      } else {
        managed.status = 'failed'
        managed.error = JSON.stringify(execOutput)
        rmSync(tempRoot, { recursive: true, force: true })
        onEvent?.({ type: 'run-error', runId, error: managed.error })
      }
      await this.studioStorage?.upsertRun({
        runId,
        runKind: 'procedure-dag',
        status: managed.status,
        workspace,
        targetId: compiled.blueprint.id,
        blueprintId: compiled.blueprint.id,
        workflowId: `procedure-dag-${compiled.blueprint.id}`,
        strata: compiled.strata,
        ...(managed.suspendedStepPath ? { suspendedStepPath: managed.suspendedStepPath } : {}),
        ...(managed.suspendPayload !== undefined ? { suspendPayload: managed.suspendPayload } : {}),
        ...(managed.finalResult !== undefined ? { finalResult: managed.finalResult } : {}),
        ...(managed.error ? { error: managed.error } : {}),
        ...(managed.status === 'suspended' ? { stagedDir, tempRoot } : {}),
        ...(managed.vaultDraftCommitId ? { vaultDraftCommitId: managed.vaultDraftCommitId } : {}),
        ...(managed.vaultDraftBranch ? { vaultDraftBranch: managed.vaultDraftBranch } : {}),
        contextSnapshot: {
          blueprint: compiled.blueprint,
          targetWorkspaceDir,
          artifactDir,
          commitToTarget: execState?.commitToTarget ?? request.commitToTarget ?? false,
          qualityMode,
          activeTags: [...(execState?.activeTags ?? request.activeTags ?? [])],
          ...(execState?.correlation ? { correlation: execState.correlation } : {}),
          ...(effectiveTraceId ? { traceId: effectiveTraceId } : {}),
          preSuspendByStage: execState?.preSuspendByStage ?? dagServices.preSuspendByStage,
          branchDecisionByStage: dagServices.branchDecisionByStage,
          ...(managed.vaultBranch ? { vaultBranch: managed.vaultBranch } : {}),
          ...(managed.vaultTspEntrypoint ? { vaultTspEntrypoint: managed.vaultTspEntrypoint } : {}),
          ...(request.manualProposalsByStage
            ? { manualProposalsByStage: request.manualProposalsByStage }
            : {}),
        },
        createdAt: managed.createdAt,
        updatedAt: new Date().toISOString(),
      })
      return managed
    } catch (err) {
      managed.status = 'failed'
      managed.error = err instanceof Error ? err.message : String(err)
      rmSync(tempRoot, { recursive: true, force: true })
      await this.studioStorage?.upsertRun({
        runId,
        runKind: 'procedure-dag',
        status: 'failed',
        workspace,
        targetId: compiled.blueprint.id,
        blueprintId: compiled.blueprint.id,
        workflowId: `procedure-dag-${compiled.blueprint.id}`,
        strata: compiled.strata,
        error: managed.error,
        createdAt: managed.createdAt,
        updatedAt: new Date().toISOString(),
      })
      onEvent?.({ type: 'run-error', runId, error: managed.error })
      throw err
    }
  }

  async resumeProcedureDag(
    runId: string,
    resumeData: ProcedureStageResumeInput,
    serviceOverrides?: ResumeProcedureDagServiceOverrides,
  ): Promise<ManagedProcedureDagRun> {
    if (this.resumingRunIds.has(runId)) {
      throw new Error(`DAG run '${runId}' is in status 'resuming', expected 'suspended'.`)
    }
    this.resumingRunIds.add(runId)
    try {
      return await this.resumeProcedureDagInternal(runId, resumeData, serviceOverrides)
    } finally {
      this.resumingRunIds.delete(runId)
    }
  }

  private async resumeProcedureDagInternal(
    runId: string,
    resumeData: ProcedureStageResumeInput,
    serviceOverrides?: ResumeProcedureDagServiceOverrides,
  ): Promise<ManagedProcedureDagRun> {
    let managed = this.runs.get(runId)
    let persistedContext: Record<string, unknown> | undefined

    if (!managed && this.studioStorage) {
      const persisted = await this.studioStorage.getRun(runId)
      if (!persisted || persisted.runKind !== 'procedure-dag') {
        throw new Error(`Unknown procedure DAG runId '${runId}'.`)
      }
      if (persisted.status !== 'suspended') {
        throw new Error(
          `DAG run '${runId}' is in status '${persisted.status}', expected 'suspended'.`,
        )
      }
      if (persisted.stagedDir && !existsSync(persisted.stagedDir)) {
        const staleMsg = `Staged workspace directory for DAG run '${runId}' no longer exists (${persisted.stagedDir}).`
        await this.studioStorage.upsertRun({
          ...persisted,
          status: 'failed',
          error: staleMsg,
          updatedAt: new Date().toISOString(),
        })
        throw new Error(staleMsg)
      }
      persistedContext = (persisted.contextSnapshot ?? {}) as Record<string, unknown>
      const targetWorkspaceDir =
        (persistedContext.targetWorkspaceDir as string | undefined) ??
        this.resolveWorkspaceDir(persisted.workspace)

      let blueprint = persistedContext.blueprint as ProcedureBlueprint | undefined
      if (!blueprint) {
        const tempCatalog = existsSync(join(targetWorkspaceDir, 'config/profile.json'))
          ? inspectWorkspaceRecipes(targetWorkspaceDir)
          : undefined
        const discovered = discoverWorkspaceBlueprints(targetWorkspaceDir, tempCatalog)
        const selected = persisted.blueprintId
          ? discovered.find((d) => d.blueprint.id === persisted.blueprintId)
          : discovered[0]
        if (!selected) {
          throw new Error(
            `Cannot rehydrate procedure blueprint '${persisted.blueprintId ?? ''}' for run '${runId}'.`,
          )
        }
        blueprint = loadProcedureBlueprint(selected.filePath)
      }

      const requiresSlotFill = blueprint.stages.some(
        (s) => (s.stageKind ?? 'slot-fill') === 'slot-fill',
      )
      const profileRelPath = blueprint.platform.profileRelPath ?? 'config/profile.json'
      const catalog =
        !requiresSlotFill && !existsSync(join(targetWorkspaceDir, profileRelPath))
          ? undefined
          : inspectWorkspaceRecipes(
              targetWorkspaceDir,
              blueprint.platform.profileRelPath
                ? { profileRelPath: blueprint.platform.profileRelPath }
                : undefined,
            )

      const compiled = compileProcedureToMastraWorkflow({ blueprint, catalog })
      const mastra = new Mastra({
        storage: this.storage,
        workflows: {
          dagWorkflow: compiled.workflow,
        },
      })
      const workflow = mastra.getWorkflow('dagWorkflow')
      const mastraRun = await workflow.createRun({ runId })

      const promptRegistry =
        this.promptRegistryOverride ?? createDefaultPromptPackRegistry(targetWorkspaceDir)
      const effectiveVault = serviceOverrides?.vault ?? this.vault
      const effectiveVaultBranch =
        serviceOverrides?.vaultBranch ??
        (persistedContext.vaultBranch as string | undefined) ??
        this.vaultBranch
      const effectiveVaultTspEntrypoint =
        serviceOverrides?.vaultTspEntrypoint ??
        (persistedContext.vaultTspEntrypoint as string | undefined) ??
        this.vaultTspEntrypoint

      const dagServices: DagRuntimeServices = {
        blueprint: compiled.blueprint,
        catalog,
        adapter: this.adapter,
        promptRegistry,
        env: this.env,
        telemetry: this.telemetry,
        ...(effectiveVault ? { vault: effectiveVault } : {}),
        ...(effectiveVaultBranch ? { vaultBranch: effectiveVaultBranch } : {}),
        ...(effectiveVaultTspEntrypoint ? { vaultTspEntrypoint: effectiveVaultTspEntrypoint } : {}),
        mockSlotFiller: this.mockSlotFiller,
        manualProposalsByStage:
          serviceOverrides?.manualProposalsByStage ??
          (persistedContext.manualProposalsByStage as
            | Readonly<Record<string, readonly SlotFillPatchProposal[]>>
            | undefined),
        pmBridge: serviceOverrides?.pmBridge ?? this.pmBridge,
        pmProducer: serviceOverrides?.pmProducer ?? this.pmProducer,
        agentBridge: serviceOverrides?.agentBridge ?? this.agentBridge,
        cliBinaryPaths: serviceOverrides?.cliBinaryPaths ?? this.cliBinaryPaths,
        mcpServerPaths: serviceOverrides?.mcpServerPaths ?? this.mcpServerPaths,
        correlation: persistedContext.correlation as CorrelationEnvelope | undefined,
        onEvent: serviceOverrides?.onEvent,
        preSuspendByStage: {
          ...((persistedContext.preSuspendByStage as Record<string, DagStageSummary> | undefined) ??
            {}),
        },
        branchDecisionByStage: {
          ...((persistedContext.branchDecisionByStage as Record<string, boolean> | undefined) ?? {}),
        },
      }
      const requestContext = new RequestContext<{ dagServices: DagRuntimeServices }>()
      requestContext.set('dagServices', dagServices)

      managed = {
        runId,
        workspace: persisted.workspace,
        blueprintId: compiled.blueprint.id,
        strata: compiled.strata,
        status: 'suspended',
        mastraRun,
        requestContext,
        ...(persisted.suspendedStepPath
          ? { suspendedStepPath: [...persisted.suspendedStepPath] }
          : {}),
        ...(persisted.suspendPayload !== undefined
          ? { suspendPayload: persisted.suspendPayload as ProcedureStageSuspendPayload }
          : {}),
        ...(persisted.stagedDir ? { stagedDir: persisted.stagedDir } : {}),
        ...(persisted.tempRoot ? { tempRoot: persisted.tempRoot } : {}),
        ...(effectiveVault ? { vault: effectiveVault } : {}),
        ...(effectiveVaultBranch ? { vaultBranch: effectiveVaultBranch } : {}),
        ...(effectiveVaultTspEntrypoint ? { vaultTspEntrypoint: effectiveVaultTspEntrypoint } : {}),
        ...(persisted.vaultDraftCommitId
          ? { vaultDraftCommitId: persisted.vaultDraftCommitId }
          : {}),
        ...(persisted.vaultDraftBranch ? { vaultDraftBranch: persisted.vaultDraftBranch } : {}),
        createdAt: persisted.createdAt,
      }
      this.runs.set(runId, managed)
    }

    if (!managed) {
      throw new Error(`Unknown procedure DAG runId '${runId}'.`)
    }
    if (managed.status !== 'suspended') {
      throw new Error(`DAG run '${runId}' is in status '${managed.status}', expected 'suspended'.`)
    }
    if (!managed.suspendedStepPath || managed.suspendedStepPath.length === 0) {
      throw new Error(`Missing suspendedStepPath on DAG run '${runId}'.`)
    }

    if (serviceOverrides) {
      const existingSvc = managed.requestContext.get('dagServices') as
        | DagRuntimeServices
        | undefined
      if (existingSvc) {
        const nextSvc: DagRuntimeServices = {
          ...existingSvc,
          ...(serviceOverrides.agentBridge ? { agentBridge: serviceOverrides.agentBridge } : {}),
          ...(serviceOverrides.cliBinaryPaths
            ? { cliBinaryPaths: serviceOverrides.cliBinaryPaths }
            : {}),
          ...(serviceOverrides.mcpServerPaths
            ? { mcpServerPaths: serviceOverrides.mcpServerPaths }
            : {}),
          ...(serviceOverrides.pmBridge ? { pmBridge: serviceOverrides.pmBridge } : {}),
          ...(serviceOverrides.pmProducer ? { pmProducer: serviceOverrides.pmProducer } : {}),
          ...(serviceOverrides.vault ? { vault: serviceOverrides.vault } : {}),
          ...(serviceOverrides.vaultBranch ? { vaultBranch: serviceOverrides.vaultBranch } : {}),
          ...(serviceOverrides.vaultTspEntrypoint
            ? { vaultTspEntrypoint: serviceOverrides.vaultTspEntrypoint }
            : {}),
          ...(serviceOverrides.manualProposalsByStage
            ? { manualProposalsByStage: serviceOverrides.manualProposalsByStage }
            : {}),
          ...(serviceOverrides.onEvent ? { onEvent: serviceOverrides.onEvent } : {}),
        }
        managed.requestContext.set('dagServices', nextSvc)
        if (serviceOverrides.vault) managed.vault = serviceOverrides.vault
      }
    }

    const res = await managed.mastraRun.resume({
      step: managed.suspendedStepPath,
      resumeData: {
        approved: resumeData.approved,
        ...(resumeData.reviewerNote ? { reviewerNote: resumeData.reviewerNote } : {}),
        ...(resumeData.commitToTarget !== undefined
          ? { commitToTarget: resumeData.commitToTarget }
          : {}),
      },
      requestContext: managed.requestContext,
      outputOptions: { includeState: true },
    })

    const state = res.state as ProcedureDagState | undefined
    const dagSvc = managed.requestContext.get('dagServices') as DagRuntimeServices | undefined

    if (res.status === 'suspended') {
      managed.status = 'suspended'
      managed.suspendedStepPath = res.suspended?.[0]
      managed.suspendPayload = unwrapSuspendedPayload(res)
      if (managed.vault && managed.stagedDir) {
        const draftRes = await managed.vault.commitWorkspace({
          workspaceDirOverride: managed.stagedDir,
          branch: `draft/${runId}`,
          message: `HITL draft checkpoint for ${runId} (${managed.suspendedStepPath?.join('/') ?? 'suspend'})`,
          source: 'hitl-draft',
          runId,
          ...(state?.traceId ? { langfuseTraceId: state.traceId } : {}),
          ...(managed.vaultTspEntrypoint ? { tspEntrypoint: managed.vaultTspEntrypoint } : {}),
        })
        managed.vaultDraftCommitId = draftRes.commit.commitId
        managed.vaultDraftBranch = draftRes.commit.branch
      }
    } else if (res.status === 'success') {
      managed.status = 'completed'
      managed.finalResult = res.result as ProcedureDagFinalResult
      await this.publishDagTelemetryScores({
        traceId: managed.finalResult.langfuseTraceId ?? state?.traceId,
        blueprintId: managed.blueprintId,
        qualityMode: state?.qualityMode ?? this.defaultQualityMode,
        result: managed.finalResult,
      })
      dagSvc?.onEvent?.({
        type: 'run-completed',
        result: managed.finalResult as unknown as Record<string, unknown>,
      })
    } else {
      managed.status = 'failed'
      managed.error = JSON.stringify(res)
      if (managed.tempRoot && existsSync(managed.tempRoot)) {
        rmSync(managed.tempRoot, { recursive: true, force: true })
      }
    }

    if (this.studioStorage) {
      const existingPersisted = persistedContext
        ? undefined
        : await this.studioStorage.getRun(runId)
      const baseContext =
        persistedContext ?? existingPersisted?.contextSnapshot ?? {}
      const updatedContext: Record<string, unknown> = {
        ...baseContext,
        ...(state?.commitToTarget !== undefined ? { commitToTarget: state.commitToTarget } : {}),
        ...(state?.preSuspendByStage || dagSvc?.preSuspendByStage
          ? {
              preSuspendByStage:
                state?.preSuspendByStage ?? dagSvc?.preSuspendByStage,
            }
          : {}),
        ...(dagSvc?.branchDecisionByStage
          ? { branchDecisionByStage: dagSvc.branchDecisionByStage }
          : {}),
      }

      await this.studioStorage.upsertRun({
        runId,
        runKind: 'procedure-dag',
        status: managed.status,
        workspace: managed.workspace,
        targetId: managed.blueprintId,
        blueprintId: managed.blueprintId,
        workflowId: `procedure-dag-${managed.blueprintId}`,
        strata: managed.strata,
        ...(managed.suspendedStepPath ? { suspendedStepPath: managed.suspendedStepPath } : {}),
        ...(managed.suspendPayload !== undefined ? { suspendPayload: managed.suspendPayload } : {}),
        ...(managed.finalResult !== undefined ? { finalResult: managed.finalResult } : {}),
        ...(managed.error ? { error: managed.error } : {}),
        ...(managed.status === 'suspended'
          ? {
              ...(managed.stagedDir ? { stagedDir: managed.stagedDir } : {}),
              ...(managed.tempRoot ? { tempRoot: managed.tempRoot } : {}),
            }
          : {}),
        ...(managed.vaultDraftCommitId ? { vaultDraftCommitId: managed.vaultDraftCommitId } : {}),
        ...(managed.vaultDraftBranch ? { vaultDraftBranch: managed.vaultDraftBranch } : {}),
        contextSnapshot: updatedContext,
        createdAt: managed.createdAt,
        updatedAt: new Date().toISOString(),
      })
    }

    return managed
  }

  dispose(): void {
    const keepSuspendedTemp = Boolean(this.studioStorage?.isPersistent)
    for (const [runId, run] of this.runs) {
      if (!(keepSuspendedTemp && run.status === 'suspended')) {
        if (run.tempRoot && existsSync(run.tempRoot)) {
          rmSync(run.tempRoot, { recursive: true, force: true })
        }
      }
      this.runs.delete(runId)
    }
  }
}

export function createProcedureDagRuntime(
  config: ProcedureDagRuntimeConfig = {},
): ProcedureDagRuntime {
  return new ProcedureDagRuntime(config)
}
