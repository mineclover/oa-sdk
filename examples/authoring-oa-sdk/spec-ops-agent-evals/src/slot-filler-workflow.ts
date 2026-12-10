/**
 * Pure Mastra (`stateSchema` + `RequestContext` + `.then()` + `.dountil()` + `suspend/resume`)
 * & Vercel AI SDK v7 (`ModelMessage[]` + `Output.object`) Slot-Filling Engine
 * backed by `PromptPackRegistry` (`md-meta-prompt-pack/v1`) and `MetaPlatformAdapter`.
 *
 * Zero `@langchain/*` imports and zero process-memory execution sidecar Maps.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Mastra } from '@mastra/core'
import { RequestContext } from '@mastra/core/request-context'
import { InMemoryStore, type MastraCompositeStore } from '@mastra/core/storage'
import { createStep, createWorkflow } from '@mastra/core/workflows'
import { z } from 'zod'
import { type AuthorAgentUsage } from '../../spec-ops/authoring-bench.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import {
  createNoopLangfuseTelemetry,
  type LangfuseTelemetrySession,
} from './langfuse-telemetry.js'
import {
  defaultMetaPlatformAdapter,
  type MetaPlatformAdapter,
} from './meta-platform-adapter.js'
import { formatMissingLinkRemediationFeedback } from './missing-link-gate.js'
import {
  type AuthoringQualityMode,
  type ModelRoutingStep,
  resolveModelLadder,
} from './model-routing.js'
import { scanWorkspaceOpenSlots, sliceUpstreamContext } from './open-slot-scanner.js'
import {
  type BlueprintValidationResult,
  discoverWorkspaceBlueprints,
  loadProcedureBlueprint,
  type ProcedureBlueprint,
  type ProcedureStageSpec,
  type SlotFillPatchProposal,
  validateProcedureBlueprint,
} from './procedure-blueprint.js'
import {
  createDefaultPromptPackRegistry,
  type PromptPackRegistry,
} from './prompt-pack.js'
import { inspectWorkspaceRecipes } from './recipe-studio.js'
import {
  applySlotFillProposal,
  copySafeProcedureArtifactsToTarget,
  stageWorkspaceCopy,
} from './slot-fill-apply.js'
import {
  buildSlotFillPromptMessages,
  invokeVercelAiSdkSlotFill,
  type MockSlotFillInvoker,
} from './slot-fill-prompt.js'
import {
  type ManagedProcedureRun,
  type ProcedureFillAttemptRecord,
  type ProcedureStageResumeInput,
  type ProcedureStageSuspendPayload,
  type ProcedureStreamEvent,
  type SlotFillingRuntimeConfig,
  StageFillAttemptRecordZodSchema,
  StageFinalResultSchema,
  StageLoopStateSchema,
  type StageRuntimeServices,
  type StageWorkflowState,
  StageWorkflowStateSchema,
  type StartProcedureStageFillRequest,
} from './slot-fill-schemas.js'
import type {
  StudioPersistedRunRecord,
  StudioStorageBackend,
} from './studio-storage.js'
import { createWorkspaceDirMap, type StudioWorkspaceId } from './workspace-registry.js'

export {
  type ApplySlotFillResult,
  applySlotFillProposal,
  AxisAOwnershipError,
  copySafeProcedureArtifactsToTarget,
  extractTouchedFilesFromEnvelope,
  stageWorkspaceCopy,
} from './slot-fill-apply.js'
export {
  buildSlotFillPromptMessages,
  type CompiledSlotFillPrompt,
  invokeVercelAiSdkSlotFill,
  type MockSlotFillInvoker,
  type SlotFillInvocationResult,
} from './slot-fill-prompt.js'
export {
  type ManagedProcedureRun,
  type ProcedureFillAttemptRecord,
  type ProcedureStageResumeInput,
  type ProcedureStageSuspendPayload,
  type ProcedureStreamEvent,
  type SlotFillingRuntimeConfig,
  StageFillAttemptRecordZodSchema,
  type StageFinalResult,
  StageFinalResultSchema,
  type StageLoopState,
  StageLoopStateSchema,
  type StageRuntimeServices,
  type StageWorkflowState,
  StageWorkflowStateSchema,
  type StartProcedureStageFillRequest,
} from './slot-fill-schemas.js'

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
  private readonly hasExplicitStorage: boolean
  private studioStorage?: StudioStorageBackend
  private mastra: Mastra
  private readonly runs = new Map<string, ManagedProcedureRun>()
  private readonly resumingRunIds = new Set<string>()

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
    this.studioStorage = config.studioStorage
    this.hasExplicitStorage = Boolean(config.storage || config.studioStorage)

    const workflow = buildSingleStageSubWorkflow('fill-procedure-stage')
    this.mastra = new Mastra({
      storage: config.storage ?? config.studioStorage?.mastraStore ?? new InMemoryStore(),
      workflows: {
        fillProcedureStage: workflow,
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
    const workflow = buildSingleStageSubWorkflow('fill-procedure-stage')
    this.mastra = new Mastra({
      storage: studioStorage.mastraStore,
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
  }) {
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

  private persistedToManagedRun(persisted: StudioPersistedRunRecord): ManagedProcedureRun {
    return {
      runId: persisted.runId,
      workspace: persisted.workspace,
      blueprintId: persisted.blueprintId ?? '',
      stageId: persisted.stageId ?? '',
      status: persisted.status === 'rejected' ? 'failed' : persisted.status,
      mastraRun: undefined,
      requestContext: new RequestContext(),
      ...(persisted.suspendedStepPath ? { suspendedStepPath: [...persisted.suspendedStepPath] } : {}),
      ...(persisted.suspendPayload !== undefined
        ? { suspendPayload: persisted.suspendPayload as ProcedureStageSuspendPayload }
        : {}),
      ...(persisted.finalResult !== undefined
        ? { finalResult: persisted.finalResult as Record<string, unknown> }
        : {}),
      ...(persisted.stagedDir ? { stagedDir: persisted.stagedDir } : {}),
      ...(persisted.tempRoot ? { tempRoot: persisted.tempRoot } : {}),
      ...(persisted.error ? { error: persisted.error } : {}),
      createdAt: persisted.createdAt,
    }
  }

  async getRunRecordAsync(runId: string): Promise<ManagedProcedureRun | undefined> {
    const live = this.runs.get(runId)
    if (live) return live
    if (!this.studioStorage) return undefined
    const persisted = await this.studioStorage.getRun(runId)
    if (!persisted || persisted.runKind !== 'procedure-stage') return undefined
    return this.persistedToManagedRun(persisted)
  }

  listLiveRuns(): readonly ManagedProcedureRun[] {
    return [...this.runs.values()]
  }

  async listRunsAsync(): Promise<readonly ManagedProcedureRun[]> {
    const merged = new Map<string, ManagedProcedureRun>()
    if (this.studioStorage) {
      const persisted = await this.studioStorage.listRuns({ runKind: 'procedure-stage' })
      for (const rec of persisted) {
        merged.set(rec.runId, this.persistedToManagedRun(rec))
      }
    }
    for (const [runId, rec] of this.runs.entries()) {
      merged.set(runId, rec)
    }
    return [...merged.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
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
      stagedDir,
      tempRoot,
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
        rmSync(tempRoot, { recursive: true, force: true })
        onEvent?.({ type: 'run-error', runId, error: managed.error })
      }
      await this.studioStorage?.upsertRun({
        runId,
        runKind: 'procedure-stage',
        status: managed.status,
        workspace,
        targetId: `${blueprint.id}:${stage.id}`,
        blueprintId: blueprint.id,
        stageId: stage.id,
        workflowId: 'fillProcedureStage',
        ...(managed.suspendedStepPath ? { suspendedStepPath: managed.suspendedStepPath } : {}),
        ...(managed.suspendPayload !== undefined ? { suspendPayload: managed.suspendPayload } : {}),
        ...(managed.finalResult !== undefined ? { finalResult: managed.finalResult } : {}),
        ...(managed.error ? { error: managed.error } : {}),
        ...(managed.status === 'suspended' ? { stagedDir, tempRoot } : {}),
        contextSnapshot: {
          targetWorkspaceDir,
          blueprint,
          stage,
          ...(request.manualProposals ? { manualProposals: request.manualProposals } : {}),
          ...(effectiveTraceId ? { traceId: effectiveTraceId } : {}),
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
        runKind: 'procedure-stage',
        status: 'failed',
        workspace,
        targetId: `${blueprint.id}:${stage.id}`,
        blueprintId: blueprint.id,
        stageId: stage.id,
        workflowId: 'fillProcedureStage',
        error: managed.error,
        createdAt: managed.createdAt,
        updatedAt: new Date().toISOString(),
      })
      onEvent?.({ type: 'run-error', runId, error: managed.error })
      throw err
    }
  }

  async resumeStageRun(
    runId: string,
    resumeData: ProcedureStageResumeInput,
  ): Promise<ManagedProcedureRun> {
    if (this.resumingRunIds.has(runId)) {
      throw new Error(`Run '${runId}' is in status 'resuming', expected 'suspended'.`)
    }
    this.resumingRunIds.add(runId)
    try {
      return await this.resumeStageRunInternal(runId, resumeData)
    } finally {
      this.resumingRunIds.delete(runId)
    }
  }

  private async resumeStageRunInternal(
    runId: string,
    resumeData: ProcedureStageResumeInput,
  ): Promise<ManagedProcedureRun> {
    let managed = this.runs.get(runId)
    let persistedContext: Record<string, unknown> | undefined

    if (!managed && this.studioStorage) {
      const persisted = await this.studioStorage.getRun(runId)
      if (!persisted || persisted.runKind !== 'procedure-stage') {
        throw new Error(`Unknown procedure runId '${runId}'.`)
      }
      if (persisted.status !== 'suspended') {
        throw new Error(
          `Run '${runId}' is in status '${persisted.status}', expected 'suspended'.`,
        )
      }
      if (persisted.stagedDir && !existsSync(persisted.stagedDir)) {
        const staleMsg = `Staged workspace directory for procedure run '${runId}' no longer exists (${persisted.stagedDir}).`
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
      const catalog = inspectWorkspaceRecipes(targetWorkspaceDir)
      const blueprint = persistedContext.blueprint as ProcedureBlueprint | undefined
      const stage =
        (persistedContext.stage as ProcedureStageSpec | undefined) ??
        blueprint?.stages.find((s) => s.id === persisted.stageId)
      if (!blueprint || !stage) {
        throw new Error(`Cannot rehydrate stage '${persisted.stageId ?? ''}' for run '${runId}'.`)
      }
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
        manualProposals: persistedContext.manualProposals as
          | readonly SlotFillPatchProposal[]
          | undefined,
      }
      const requestContext = new RequestContext<{ services: StageRuntimeServices }>()
      requestContext.set('services', services)
      const workflow = this.mastra.getWorkflow('fillProcedureStage')
      const mastraRun = await workflow.createRun({ runId })
      managed = {
        runId,
        workspace: persisted.workspace,
        blueprintId: persisted.blueprintId ?? blueprint.id,
        stageId: persisted.stageId ?? stage.id,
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
        createdAt: persisted.createdAt,
      }
      this.runs.set(runId, managed)
    }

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
      if (managed.tempRoot) {
        rmSync(managed.tempRoot, { recursive: true, force: true })
      }
    }

    await this.studioStorage?.upsertRun({
      runId,
      runKind: 'procedure-stage',
      status: managed.status,
      workspace: managed.workspace,
      targetId: `${managed.blueprintId}:${managed.stageId}`,
      blueprintId: managed.blueprintId,
      stageId: managed.stageId,
      workflowId: 'fillProcedureStage',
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
      ...(persistedContext ? { contextSnapshot: persistedContext } : {}),
      createdAt: managed.createdAt,
      updatedAt: new Date().toISOString(),
    })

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
