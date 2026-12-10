/**
 * Upstream Mastra Multi-Stage DAG Compiler & Runtime (`compileProcedureToMastraWorkflow`).
 *
 * Translates any acyclic `ProcedureBlueprint` (`md-meta-procedure-blueprint/v1`) into a native
 * `@mastra/core` Workflow combining:
 *   - Kahn topological strata -> `.then()` (serial stages) & `.parallel()` (independent strata)
 *   - Stage conditions (`skipIfZeroOpenSlots`, `onlyWhenTagPresent`) -> `.branch()`
 *   - `.dountil()` / multi-attempt GPT-6 escalation (`cost-first` -> `terra` -> `sol`) or `manualProposalsByStage`
 *   - Mid-DAG & multi-stage HITL `suspend` / `resume` with final atomic workspace commit
 *   - Native Mastra `stateSchema` + `RequestContext` + `PromptPackRegistry` + `MetaPlatformAdapter`
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { Mastra } from '@mastra/core'
import { RequestContext } from '@mastra/core/request-context'
import { InMemoryStore, type MastraCompositeStore } from '@mastra/core/storage'
import { createStep, createWorkflow } from '@mastra/core/workflows'
import { z } from 'zod'
import type { SpecVaultManager } from '../../../../packages/authoring-kit/src/vault/index.js'
import { type AuthorAgentUsage } from '../../spec-ops/authoring-bench.js'
import {
  type AuthoringQualityMode,
  resolveModelLadder,
} from './model-routing.js'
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
import {
  evaluateMissingLinkGate,
  formatMissingLinkRemediationFeedback,
  type MissingLinkGateReport,
} from './missing-link-gate.js'
import {
  scanWorkspaceOpenSlots,
  sliceUpstreamContext,
} from './open-slot-scanner.js'
import {
  computeTopologicalStrata,
  discoverWorkspaceBlueprints,
  loadProcedureBlueprint,
  type ProcedureBlueprint,
  type ProcedureStageSpec,
  type SlotFillPatchProposal,
  StageKindZodSchema,
  validateProcedureBlueprint,
} from './procedure-blueprint.js'
import {
  createDefaultPromptPackRegistry,
  type PromptPackRegistry,
} from './prompt-pack.js'
import {
  DEFAULT_SPEC_OPS_DIR,
  inspectWorkspaceRecipes,
  type WorkspaceRecipeCatalog,
} from './recipe-studio.js'
import {
  applySlotFillProposal,
  buildSlotFillPromptMessages,
  copySafeProcedureArtifactsToTarget,
  invokeVercelAiSdkSlotFill,
  type MockSlotFillInvoker,
  type ProcedureFillAttemptRecord,
  type ProcedureStageResumeInput,
  type ProcedureStageSuspendPayload,
  type ProcedureStreamEvent,
  StageFillAttemptRecordZodSchema,
  stageWorkspaceCopy,
  unwrapSuspendedPayload,
} from './slot-filler-workflow.js'
import type {
  StudioPersistedRunRecord,
  StudioStorageBackend,
} from './studio-storage.js'
import { createWorkspaceDirMap, type StudioWorkspaceId } from './workspace-registry.js'
import {
  type AgentDelegationBridge,
  assertSafeArtifactIsolationPath,
  type CorrelationEnvelope,
  executeAgentDelegationTransport,
  executeCliJsonTransport,
  executePmDispatchEvalTransport,
  executeStdioMcpTool,
  type PmDomainEngineBridge,
  runMeetingLedgerMdHitlSyncAndVerify,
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

function resolveTemplateDotPath(root: Record<string, unknown>, pathExpr: string): unknown {
  const parts = pathExpr.split('.').filter(Boolean)
  let current: unknown = root
  for (const part of parts) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function interpolateTemplateValue<T>(value: T, contextVars: Record<string, unknown>): T {
  if (typeof value === 'string') {
    const exactMatch = /^\{\{([a-zA-Z0-9_.-]+)\}\}$/.exec(value)
    if (exactMatch) {
      const resolved = resolveTemplateDotPath(contextVars, exactMatch[1]!)
      if (resolved !== undefined) return resolved as T
    }
    return value.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (raw, expr: string) => {
      const resolved = resolveTemplateDotPath(contextVars, expr)
      if (resolved === undefined) return raw
      return typeof resolved === 'string' ? resolved : JSON.stringify(resolved)
    }) as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateTemplateValue(item, contextVars)) as T
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateTemplateValue(v, contextVars)
    }
    return out as T
  }
  return value
}

function collectFilesRecursive(rootDir: string, prefix = ''): string[] {
  if (!existsSync(rootDir)) return []
  const collected: string[] = []
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const abs = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      collected.push(...collectFilesRecursive(abs, rel))
    } else if (entry.isFile()) {
      collected.push(rel)
    }
  }
  return collected.sort()
}

function validateCliPathArgsIsolation(args: readonly string[]): void {
  const pathFlags = new Set(['--dir', '--out', '--output', '--ledger-dir'])
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!
    if (pathFlags.has(token) && args[i + 1]) {
      assertSafeArtifactIsolationPath(args[i + 1]!)
    } else {
      for (const flag of pathFlags) {
        if (token.startsWith(`${flag}=`)) {
          assertSafeArtifactIsolationPath(token.slice(flag.length + 1))
        }
      }
    }
  }
}

async function executeNonSlotStage(params: {
  readonly stage: ProcedureStageSpec
  readonly stageKind: Exclude<NonNullable<ProcedureStageSpec['stageKind']>, 'slot-fill'>
  readonly state: ProcedureDagState
  readonly setState: (state: ProcedureDagState) => Promise<void>
  readonly svc: DagRuntimeServices
  readonly resumeData?: ProcedureStageResumeInput
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly suspend: (payload: any) => any
}): Promise<DagStageSummary> {
  const { stage, stageKind, state, setState, svc, resumeData, suspend } = params
  const correlation: CorrelationEnvelope = state.correlation ??
    svc.correlation ?? {
      runId: state.runId,
      workflowId: state.blueprintId,
      processId: state.runId,
      ...(state.traceId ? { traceId: state.traceId } : {}),
    }

  const contextVars: Record<string, unknown> = {
    runId: state.runId,
    workflowId: correlation.workflowId,
    processId: correlation.processId,
    meetingId: correlation.meetingId ?? '',
    stagedDir: state.stagedDir,
    artifactDir: state.artifactDir,
    correlation,
    stage: Object.fromEntries(
      Object.entries(state.stageOutputs).map(([k, v]) => [k, { output: v }]),
    ),
  }

  if (stageKind === 'cli-json-step') {
    const cli = stage.cliSpec
    if (!cli) {
      throw new Error(`Stage '${stage.id}' has stageKind='cli-json-step' without cliSpec.`)
    }
    const args = interpolateTemplateValue([...cli.args], contextVars)
    const cwd = cli.cwd ? assertSafeArtifactIsolationPath(interpolateTemplateValue(cli.cwd, contextVars)) : state.artifactDir
    validateCliPathArgsIsolation(args)

    const res = executeCliJsonTransport({
      binary: cli.binary,
      args,
      cwd,
      customBinaries: svc.cliBinaryPaths,
      pinnedMode: cli.pinnedMode,
      failOnHeld: cli.failOnHeld,
    })
    const passed = res.ok
    const touchedFiles = collectFilesRecursive(state.artifactDir).map((f) => `artifacts/${f}`)
    return {
      stageId: stage.id,
      stageKind,
      status: passed ? 'completed' : 'failed',
      approved: passed,
      passed,
      remainingOpenSlots: passed ? 0 : 1,
      attempts: 1,
      finalModel: `cli:${cli.binary}`,
      touchedFiles,
      attemptRecords: [],
      stageOutput: res.data ?? { stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode },
      ...(res.errorMessage ? { reason: res.errorMessage } : {}),
    }
  }

  if (stageKind === 'mcp-agent-step') {
    const mcp = stage.mcpSpec
    if (!mcp) {
      throw new Error(`Stage '${stage.id}' has stageKind='mcp-agent-step' without mcpSpec.`)
    }
    const args = interpolateTemplateValue(mcp.arguments, contextVars)
    const cwd = mcp.cwd ? assertSafeArtifactIsolationPath(interpolateTemplateValue(mcp.cwd, contextVars)) : state.artifactDir
    if (typeof args.ledger_dir === 'string' && args.ledger_dir) {
      assertSafeArtifactIsolationPath(args.ledger_dir)
    }

    const res = await executeStdioMcpTool({
      server: mcp.server,
      toolName: mcp.toolName,
      arguments: args,
      cwd,
      customServers: svc.mcpServerPaths,
    })
    const passed = res.ok && !res.isError
    return {
      stageId: stage.id,
      stageKind,
      status: passed ? 'completed' : 'failed',
      approved: passed,
      passed,
      remainingOpenSlots: passed ? 0 : 1,
      attempts: 1,
      finalModel: `mcp:${mcp.server}/${mcp.toolName}`,
      touchedFiles: [],
      attemptRecords: [],
      stageOutput: res.data ?? { rawText: res.rawText },
      ...(res.error ? { reason: res.error } : {}),
    }
  }

  if (stageKind === 'pm-dispatch-eval') {
    const pm = stage.pmSpec
    if (!pm) {
      throw new Error(`Stage '${stage.id}' has stageKind='pm-dispatch-eval' without pmSpec.`)
    }
    if (!svc.pmBridge) {
      return {
        stageId: stage.id,
        stageKind,
        status: 'failed',
        approved: false,
        passed: false,
        remainingOpenSlots: 1,
        attempts: 1,
        finalModel: `pm:${pm.domain}`,
        touchedFiles: [],
        attemptRecords: [],
        reason: `No PmDomainEngineBridge configured for stage '${stage.id}' (${pm.domain}).`,
      }
    }
    const input = interpolateTemplateValue(pm.inputTemplate, contextVars)
    const producer: (
      packet: TailoredWorkPacketSummary,
    ) => Promise<StandardReturnEnvelopeSummary> | StandardReturnEnvelopeSummary =
      svc.pmProducer ??
      (async (packet) => ({
        ...(packet.packet_id ? { packet_id: packet.packet_id } : {}),
        process_id: packet.process_id,
        structured_payload: {
          domain: pm.domain,
          correlation,
          producedAt: new Date().toISOString(),
        },
      }))

    const pmRes = await executePmDispatchEvalTransport({
      domain: pm.domain,
      bridge: svc.pmBridge,
      correlation,
      input,
      producer,
    })
    const failedCount = Array.isArray(pmRes.report.issues)
      ? pmRes.report.issues.length
      : pmRes.passed
        ? 0
        : 1
    return {
      stageId: stage.id,
      stageKind,
      status: pmRes.passed ? 'completed' : 'failed',
      approved: pmRes.passed,
      passed: pmRes.passed,
      remainingOpenSlots: pmRes.passed ? 0 : Math.max(1, failedCount),
      attempts: 1,
      finalModel: `pm:${pm.domain}`,
      touchedFiles: [],
      attemptRecords: [],
      stageOutput: pmRes,
      ...(pmRes.failureReason ? { reason: pmRes.failureReason } : {}),
    }
  }

  if (stageKind === 'agent-delegate') {
    const delegateSpec = stage.agentDelegateSpec
    if (!delegateSpec) {
      throw new Error(
        `Stage '${stage.id}' has stageKind='agent-delegate' without agentDelegateSpec.`,
      )
    }

    if (stage.approvalGate === 'hitl' && resumeData) {
      const cached = svc.preSuspendByStage[stage.id] ?? state.preSuspendByStage?.[stage.id]
      if (cached) {
        const approved = Boolean(resumeData.approved && cached.passed)
        return {
          ...cached,
          approved,
          status: approved ? 'completed' : 'failed',
          ...(resumeData.reviewerNote ? { reviewerNote: resumeData.reviewerNote } : {}),
        }
      }
    }

    if (!svc.agentBridge) {
      return {
        stageId: stage.id,
        stageKind,
        status: 'failed',
        approved: false,
        passed: false,
        remainingOpenSlots: 1,
        attempts: 1,
        finalModel: `${delegateSpec.protocol}:${delegateSpec.agentId}`,
        touchedFiles: [],
        attemptRecords: [],
        reason: `No AgentDelegationBridge configured for stage '${stage.id}' (${delegateSpec.protocol}:${delegateSpec.agentId}).`,
      }
    }

    const input = interpolateTemplateValue(delegateSpec.inputTemplate, contextVars)
    const delRes = await executeAgentDelegationTransport({
      bridge: svc.agentBridge,
      request: {
        agentId: delegateSpec.agentId,
        protocol: delegateSpec.protocol,
        sessionMode: delegateSpec.sessionMode,
        workspacePolicy: delegateSpec.workspacePolicy,
        correlation,
        input,
        validationGates: delegateSpec.validationGates,
        ...(delegateSpec.timeoutMs ? { timeoutMs: delegateSpec.timeoutMs } : {}),
      },
    })

    const summary: DagStageSummary = {
      stageId: stage.id,
      stageKind,
      status: delRes.passed ? 'completed' : 'failed',
      approved: delRes.passed,
      passed: delRes.passed,
      remainingOpenSlots: delRes.passed ? 0 : 1,
      attempts: 1,
      finalModel: `${delRes.protocol}:${delRes.agentId}`,
      touchedFiles: [...(delRes.touchedFiles ?? [])],
      attemptRecords: [],
      stageOutput: delRes,
      ...(delRes.failureReason ? { reason: delRes.failureReason } : {}),
    }

    if (stage.approvalGate === 'hitl' && !resumeData) {
      svc.preSuspendByStage[stage.id] = summary
      await setState({
        ...state,
        preSuspendByStage: {
          ...(state.preSuspendByStage ?? {}),
          [stage.id]: summary,
        },
      })
      await suspend({
        runKind: 'procedure-stage' as const,
        runId: state.runId,
        workspace: state.workspace,
        blueprintId: svc.blueprint.id,
        stageId: stage.id,
        attempts: [],
        passed: delRes.passed,
        remainingOpenSlots: summary.remainingOpenSlots,
        touchedFiles: [...summary.touchedFiles],
        filePreviews: [
          {
            path: `delegation/${stage.id}.json`,
            content: JSON.stringify(delRes, null, 2),
          },
        ],
        finalModel: summary.finalModel,
        ...(state.traceId ? { langfuseTraceId: state.traceId } : {}),
        promptForReviewer: delRes.passed
          ? `Delegated agent '${delRes.agentId}' (${delRes.protocol}) passed validation gates. Approve to continue DAG.`
          : `Delegated agent '${delRes.agentId}' (${delRes.protocol}) failed validation: ${delRes.failureReason ?? 'unknown'}.`,
      })
      return {
        ...summary,
        approved: false,
      }
    }

    return summary
  }

  // stageKind === 'md-hitl-ledger'
  const hitlSpec = stage.ledgerHitlSpec
  if (!hitlSpec) {
    throw new Error(`Stage '${stage.id}' has stageKind='md-hitl-ledger' without ledgerHitlSpec.`)
  }
  const ledgerDir = assertSafeArtifactIsolationPath(
    interpolateTemplateValue(hitlSpec.ledgerDir, contextVars),
  )
  const feedbackPath = join(ledgerDir, hitlSpec.feedbackFileName)
  const feedbackContent = existsSync(feedbackPath) ? readFileSync(feedbackPath, 'utf8') : ''

  if (stage.approvalGate === 'hitl' && !resumeData) {
    await suspend({
      runKind: 'procedure-stage' as const,
      runId: state.runId,
      workspace: state.workspace,
      blueprintId: svc.blueprint.id,
      stageId: stage.id,
      attempts: [],
      passed: true,
      remainingOpenSlots: 0,
      touchedFiles: existsSync(feedbackPath) ? [hitlSpec.feedbackFileName] : [],
      filePreviews: feedbackContent
        ? [{ path: hitlSpec.feedbackFileName, content: feedbackContent }]
        : [],
      finalModel: 'md-hitl-ledger:awaiting-human-md',
      ...(state.traceId ? { langfuseTraceId: state.traceId } : {}),
      promptForReviewer: `Review and answer open items in ${hitlSpec.feedbackFileName}, then resume stage '${stage.id}'.`,
    })
    return {
      stageId: stage.id,
      stageKind,
      status: 'completed',
      approved: false,
      passed: true,
      remainingOpenSlots: 0,
      attempts: 0,
      finalModel: 'md-hitl-ledger:awaiting-human-md',
      touchedFiles: existsSync(feedbackPath) ? [hitlSpec.feedbackFileName] : [],
      attemptRecords: [],
    }
  }

  const profilePath = hitlSpec.profilePath
    ? interpolateTemplateValue(hitlSpec.profilePath, contextVars)
    : undefined
  const hitlRes = runMeetingLedgerMdHitlSyncAndVerify({
    ledgerDir,
    ...(profilePath ? { profilePath } : {}),
    verifyWithMdMetaCore: hitlSpec.verifyWithMdMetaCore,
  })
  const approved = stage.approvalGate === 'hitl' ? Boolean(resumeData?.approved && hitlRes.ok) : hitlRes.ok
  const ledgerFiles = collectFilesRecursive(ledgerDir)
    .filter((f) => f.endsWith('.md') || f.endsWith('.json'))
    .map((f) => {
      const absFile = join(ledgerDir, f)
      const relFromArtifact = relative(state.artifactDir, absFile).replace(/\\/g, '/')
      return relFromArtifact && !relFromArtifact.startsWith('..')
        ? `artifacts/${relFromArtifact}`
        : absFile
    })

  return {
    stageId: stage.id,
    stageKind,
    status: hitlRes.ok ? 'completed' : 'failed',
    approved,
    passed: hitlRes.ok,
    remainingOpenSlots: hitlRes.ok ? 0 : 1,
    attempts: 1,
    finalModel: 'meeting-cli:ledger-sync-verify',
    touchedFiles: ledgerFiles,
    attemptRecords: [],
    stageOutput: hitlRes,
    ...(resumeData?.reviewerNote ? { reviewerNote: resumeData.reviewerNote } : {}),
  }
}

function normalizeStageFileKey(filePath: string): string {
  const clean = filePath.replace(/\\/g, '/').replace(/^\/+/, '')
  return clean.startsWith('docs/') ? clean.slice('docs/'.length) : clean
}

function isMissingLinkReportCleanForStage(params: {
  readonly report: MissingLinkGateReport | undefined
  readonly stageRecipes: readonly string[]
  readonly stageEntityIds: ReadonlySet<string>
  readonly stageFilePaths: ReadonlySet<string>
  readonly allowDeferredOrphans?: boolean
}): { readonly passed: boolean; readonly relevantDiagnostics: readonly string[] } {
  const { report, stageRecipes, stageEntityIds, stageFilePaths } = params
  if (!report || report.passed) {
    return { passed: true, relevantDiagnostics: [] }
  }

  const recipeSet = new Set(stageRecipes)
  const relevant: string[] = []

  for (const edge of report.brokenGraphEdges) {
    if (
      recipeSet.has(edge.sourceRecipeId) ||
      (edge.sourceIdentity && stageEntityIds.has(edge.sourceIdentity))
    ) {
      relevant.push(
        `[broken-edge] ${edge.sourceIdentity ?? edge.sourceFilePath} (${edge.kind} ${edge.fieldPath ?? ''}) -> '${edge.target}': ${edge.brokenReason ?? 'unresolved'}`,
      )
    }
  }

  for (const iss of [
    ...report.danglingSectionRefs,
    ...report.schemaMismatches,
    ...report.missingResourcePaths,
    ...report.proseLinkParityIssues,
    ...report.duplicateIdentities,
    ...report.otherIssues,
  ]) {
    if (stageFilePaths.has(normalizeStageFileKey(iss.filePath))) {
      relevant.push(`[${iss.code}] ${iss.filePath}: ${iss.message}`)
    }
  }

  for (const hook of report.domainHookIssues) {
    const fileMatch = hook.filePath ? stageFilePaths.has(normalizeStageFileKey(hook.filePath)) : false
    const idMatch = hook.entityId ? stageEntityIds.has(hook.entityId) : false
    if (idMatch || fileMatch) {
      relevant.push(`[${hook.hookId}:${hook.code}] ${hook.entityId ?? hook.filePath ?? ''}: ${hook.message}`)
    }
  }

  if (!params.allowDeferredOrphans) {
    for (const orphan of report.orphanNodes) {
      if (
        orphan.recipeId &&
        recipeSet.has(orphan.recipeId) &&
        orphan.inDegree === 0 &&
        orphan.outDegree === 0
      ) {
        relevant.push(`[orphan] ${orphan.identity ?? orphan.label} (${orphan.recipeId}) is completely disconnected`)
      }
    }
  }

  return {
    passed: relevant.length === 0,
    relevantDiagnostics: relevant,
  }
}

function getDagServices(
  requestContext: RequestContext<{ dagServices: DagRuntimeServices }>,
): DagRuntimeServices {
  const svc = requestContext.get('dagServices')
  if (!svc) {
    throw new Error('Missing dagServices in Mastra RequestContext')
  }
  return svc
}

function buildStageExecutionStep(stage: ProcedureStageSpec, strata: readonly (readonly string[])[]) {
  const stepResumeSchema = z.object({
    approved: z.boolean(),
    reviewerNote: z.string().optional(),
    commitToTarget: z.boolean().optional(),
  })

  const stepSuspendSchema = z.object({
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
  })

  return createStep({
    id: stage.id,
    inputSchema: DagTokenSchema,
    outputSchema: DagStageSummaryZodSchema,
    stateSchema: ProcedureDagStateSchema,
    resumeSchema: stepResumeSchema,
    suspendSchema: stepSuspendSchema,
    execute: async ({ state, setState, requestContext, resumeData, suspend }) => {
      const svc = getDagServices(requestContext as never)
      const stageKind = stage.stageKind ?? 'slot-fill'

      const effectiveCommitToTarget = resumeData
        ? (resumeData.commitToTarget ?? state.commitToTarget)
        : state.commitToTarget
      const effectiveState: ProcedureDagState =
        resumeData && effectiveCommitToTarget !== state.commitToTarget
          ? { ...state, commitToTarget: effectiveCommitToTarget }
          : state
      if (resumeData && effectiveCommitToTarget !== state.commitToTarget) {
        await setState(effectiveState)
      }

      if (stageKind !== 'slot-fill') {
        return await executeNonSlotStage({
          stage,
          stageKind,
          state: effectiveState,
          setState,
          svc,
          resumeData,
          suspend,
        })
      }

      const catalog = svc.catalog
      if (!catalog) {
        throw new Error(`Stage '${stage.id}' requires WorkspaceRecipeCatalog for slot-fill execution.`)
      }

      // Handle HITL resume cleanly using pre-suspend summary or re-scan on disk (no duplicate LLM calls)
      if (stage.approvalGate === 'hitl' && resumeData) {
        const cached = svc.preSuspendByStage[stage.id] ?? effectiveState.preSuspendByStage?.[stage.id]
        const postScan = cached
          ? undefined
          : scanWorkspaceOpenSlots({
              workspaceDir: effectiveState.stagedDir,
              blueprint: svc.blueprint,
              stageId: stage.id,
              catalog,
              includeMissingLinkReport: true,
              adapter: svc.adapter,
            })

        const passed = cached
          ? cached.passed
          : Boolean(postScan && postScan.totalOpenSlots === 0 && (postScan.missingLinkReport?.passed ?? true))
        const remainingOpenSlots = cached
          ? cached.remainingOpenSlots
          : (postScan?.totalOpenSlots ?? 0)
        const touchedFiles = cached ? [...cached.touchedFiles] : []
        const attemptRecords = cached ? [...cached.attemptRecords] : []

        return {
          stageId: stage.id,
          status: 'completed' as const,
          approved: Boolean(resumeData.approved && passed),
          passed,
          remainingOpenSlots,
          attempts: cached?.attempts ?? attemptRecords.length,
          finalModel: cached?.finalModel ?? 'hitl-resumed',
          touchedFiles,
          attemptRecords,
          ...(resumeData.reviewerNote ? { reviewerNote: resumeData.reviewerNote } : {}),
        }
      }

      const manualForStage = svc.manualProposalsByStage?.[stage.id]
      const mode: 'llm' | 'manual' = manualForStage && manualForStage.length > 0 ? 'manual' : 'llm'

      const qualityTier = stage.qualityTier ?? state.qualityMode
      const routing = resolveModelLadder({
        stage: 'routine-spec-edit',
        criticality: 'standard',
        qualityOverride: qualityTier,
      })
      const routingSteps = routing.ladderSteps
      const maxAttempts =
        mode === 'manual' ? 1 : (stage.maxEscalationAttempts ?? routingSteps.length)

      const initialScan = scanWorkspaceOpenSlots({
        workspaceDir: state.stagedDir,
        blueprint: svc.blueprint,
        stageId: stage.id,
        catalog,
        includeMissingLinkReport: true,
        adapter: svc.adapter,
      })

      svc.onEvent?.({
        type: 'slot-scan',
        runId: state.runId,
        blueprintId: svc.blueprint.id,
        stageId: stage.id,
        entityCount: initialScan.entities.length,
        openSlotCount: initialScan.totalOpenSlots,
        openSlots: initialScan.openSlots,
      })

      const attemptRecords: ProcedureFillAttemptRecord[] = []
      const stageTouched = new Set<string>()

      const initialEntityIds = new Set(initialScan.entities.map((e) => e.entityId))
      const initialFilePaths = new Set(
        initialScan.entities.map((e) => normalizeStageFileKey(e.filePath)),
      )
      const initialStageGate = isMissingLinkReportCleanForStage({
        report: initialScan.missingLinkReport,
        stageRecipes: stage.targetRecipes,
        stageEntityIds: initialEntityIds,
        stageFilePaths: initialFilePaths,
      })

      let currentScan = initialScan
      let passed =
        currentScan.totalOpenSlots === 0 &&
        initialStageGate.passed &&
        mode !== 'manual'
      let remediationFeedback =
        !initialStageGate.passed
          ? initialStageGate.relevantDiagnostics.join('\n')
          : undefined
      let finalModel = mode === 'manual' ? 'manual-form' : routingSteps[0]!.model

      let attempt = 0
      while (!passed && attempt < maxAttempts) {
        attempt += 1
        const stepSpec = routingSteps[Math.min(attempt - 1, routingSteps.length - 1)]!
        const attemptModel = mode === 'manual' ? 'manual-form' : stepSpec.model
        const attemptEffort = mode === 'manual' ? undefined : stepSpec.reasoningEffort
        finalModel = attemptModel

        svc.onEvent?.({
          type: 'attempt-start',
          runId: state.runId,
          stageId: stage.id,
          attempt,
          maxAttempts,
          mode,
          model: attemptModel,
        })

        const entitiesWithOpenSlots = currentScan.entities.filter((e) => e.openSlots.length > 0)
        const targetEntities =
          entitiesWithOpenSlots.length > 0 ? entitiesWithOpenSlots : currentScan.entities

        const upstream = sliceUpstreamContext({
          scan: currentScan,
          blueprint: svc.blueprint,
          stageId: stage.id,
          catalog,
        })

        let proposals: SlotFillPatchProposal[] = []
        let invocationUsage: AuthorAgentUsage | undefined
        let durationMs = 0
        const t0 = Date.now()

        if (mode === 'manual') {
          proposals = [...(manualForStage ?? [])]
          durationMs = Date.now() - t0
        } else {
          const compiledPrompt = buildSlotFillPromptMessages({
            blueprint: svc.blueprint,
            stage,
            upstreamContext: upstream,
            targetEntities,
            remediationFeedback,
            attempt,
            workspaceDir: state.stagedDir,
            promptRegistry: svc.promptRegistry,
          })

          const invocation = await svc.telemetry.traceGeneration(
            {
              name: `dag-slot-fill:${svc.blueprint.id}:${stage.id}:attempt-${attempt}`,
              framework: 'mastra',
              model: attemptModel,
              reasoningEffort: attemptEffort,
              caseId: `${svc.blueprint.id}/${stage.id}`,
              attempt,
              stage: stage.id,
              inputSummary: `strata=${JSON.stringify(strata)}; pack=${compiledPrompt.packId}/${compiledPrompt.templateId}; entities=${targetEntities.map((e) => e.entityId).join(',')}`,
            },
            async () => {
              const res = svc.mockSlotFiller
                ? await svc.mockSlotFiller({
                    blueprintId: svc.blueprint.id,
                    stageId: stage.id,
                    attempt,
                    model: attemptModel,
                    reasoningEffort: attemptEffort,
                    targetEntities,
                    upstreamContext: upstream,
                    system: compiledPrompt.system,
                    messages: compiledPrompt.messages,
                  })
                : await invokeVercelAiSdkSlotFill({
                    apiKey: svc.env!.openaiApiKey,
                    baseUrl: svc.env!.openaiBaseUrl,
                    model: attemptModel,
                    reasoningEffort: attemptEffort,
                    system: compiledPrompt.system,
                    messages: compiledPrompt.messages,
                    functionId: `dag-slot-fill:${svc.blueprint.id}:${stage.id}:${attemptModel}`,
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

        for (const proposal of proposals) {
          const snapshot = snapshotByEntityId.get(proposal.entityId)
          const res = applySlotFillProposal({
            workspaceDir: state.stagedDir,
            blueprint: svc.blueprint,
            proposal,
            dryRun: false,
            ...(snapshot ? { entitySnapshot: snapshot } : {}),
            adapter: svc.adapter,
          })
          appliedSetCount += res.appliedSetCount
          appliedProseCount += res.appliedProseCount
          for (const f of res.touchedFiles) {
            attemptTouched.add(f)
            stageTouched.add(f)
          }
          if (!res.ok) {
            applyErrors.push(...res.errors)
          }
        }

        svc.onEvent?.({
          type: 'proposals-applied',
          runId: state.runId,
          stageId: stage.id,
          attempt,
          entityIds: proposals.map((p) => p.entityId),
          appliedSetCount,
          appliedProseCount,
          touchedFiles: Array.from(attemptTouched).sort(),
        })

        const postScan = scanWorkspaceOpenSlots({
          workspaceDir: state.stagedDir,
          blueprint: svc.blueprint,
          stageId: stage.id,
          catalog,
          includeMissingLinkReport: true,
          adapter: svc.adapter,
        })

        const postEntityIds = new Set(postScan.entities.map((e) => e.entityId))
        const postFilePaths = new Set(
          postScan.entities.map((e) => normalizeStageFileKey(e.filePath)),
        )
        const hasDownstreamStages = svc.blueprint.stages.some((other) =>
          other.dependsOn.includes(stage.id),
        )
        const stageGate = isMissingLinkReportCleanForStage({
          report: postScan.missingLinkReport,
          stageRecipes: stage.targetRecipes,
          stageEntityIds: postEntityIds,
          stageFilePaths: postFilePaths,
          allowDeferredOrphans: hasDownstreamStages,
        })

        const passedMissingLink = stageGate.passed
        passed =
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
        if (!stageGate.passed) {
          feedbackParts.push(
            stageGate.relevantDiagnostics.length > 0
              ? stageGate.relevantDiagnostics.join('\n')
              : postScan.missingLinkReport
                ? formatMissingLinkRemediationFeedback(postScan.missingLinkReport)
                : '',
          )
        }
        remediationFeedback =
          feedbackParts.length > 0 ? feedbackParts.join('\n\n') : undefined

        attemptRecords.push({
          attempt,
          mode,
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
        })

        svc.onEvent?.({
          type: 'slot-verify',
          runId: state.runId,
          stageId: stage.id,
          attempt,
          remainingOpenSlots: postScan.totalOpenSlots,
          passedMissingLinkGate: passedMissingLink,
          passed,
          ...(remediationFeedback ? { remediationFeedback } : {}),
        })

        currentScan = postScan
      }

      const touchedSorted = Array.from(stageTouched).sort()
      const stageSummary: DagStageSummary = {
        stageId: stage.id,
        status: 'completed',
        approved: passed,
        passed,
        remainingOpenSlots: currentScan.totalOpenSlots,
        attempts: attempt,
        finalModel,
        touchedFiles: touchedSorted,
        attemptRecords,
      }

      if (stage.approvalGate === 'hitl') {
        svc.preSuspendByStage[stage.id] = stageSummary
        await setState({
          ...effectiveState,
          preSuspendByStage: {
            ...(effectiveState.preSuspendByStage ?? {}),
            [stage.id]: stageSummary,
          },
        })
        const filePreviews = touchedSorted.map((rel) => ({
          path: rel,
          content: existsSync(join(effectiveState.stagedDir, rel))
            ? readFileSync(join(effectiveState.stagedDir, rel), 'utf8')
            : '',
        }))
        const payload: ProcedureStageSuspendPayload = {
          runKind: 'procedure-stage',
          runId: effectiveState.runId,
          workspace: effectiveState.workspace,
          blueprintId: svc.blueprint.id,
          stageId: stage.id,
          passed,
          remainingOpenSlots: currentScan.totalOpenSlots,
          touchedFiles: touchedSorted,
          attempts: attemptRecords,
          filePreviews,
          finalModel,
          ...(effectiveState.traceId ? { langfuseTraceId: effectiveState.traceId } : {}),
          promptForReviewer: passed
            ? `DAG stage '${stage.id}' filled all required slots and passed Missing-Link checks. Approve to continue DAG.`
            : `DAG stage '${stage.id}' ended with ${currentScan.totalOpenSlots} open slot(s) or gate failure.`,
        }
        svc.onEvent?.({ type: 'hitl-required', payload })
        return await suspend({
          ...payload,
          touchedFiles: [...payload.touchedFiles],
          attempts: [...payload.attempts],
          filePreviews: payload.filePreviews.map((p) => ({ ...p })),
        })
      }

      return stageSummary
    },
  })
}

function buildStageSkipStep(stage: ProcedureStageSpec) {
  return createStep({
    id: `${stage.id}__skip`,
    inputSchema: DagTokenSchema,
    outputSchema: DagStageSummaryZodSchema,
    stateSchema: ProcedureDagStateSchema,
    execute: async ({ state, requestContext }) => {
      const svc = getDagServices(requestContext as never)
      const reason = stage.condition?.onlyWhenTagPresent &&
        !state.activeTags.includes(stage.condition.onlyWhenTagPresent)
        ? `tag '${stage.condition.onlyWhenTagPresent}' not active`
        : 'zero open slots (skipIfZeroOpenSlots=true)'
      svc.onEvent?.({
        type: 'stage-skipped',
        runId: state.runId,
        stageId: stage.id,
        reason,
      })
      return {
        stageId: stage.id,
        status: 'skipped' as const,
        approved: true,
        passed: true,
        remainingOpenSlots: 0,
        attempts: 0,
        finalModel: 'skipped',
        touchedFiles: [],
        attemptRecords: [],
        reason,
      }
    },
  })
}

function evaluateStageBranchCondition(params: {
  readonly stage: ProcedureStageSpec
  readonly state: ProcedureDagState
  readonly svc: DagRuntimeServices
}): boolean {
  const { stage, state, svc } = params
  if (Object.prototype.hasOwnProperty.call(svc.branchDecisionByStage, stage.id)) {
    return svc.branchDecisionByStage[stage.id]!
  }
  const cond = stage.condition
  if (!cond) {
    svc.branchDecisionByStage[stage.id] = true
    return true
  }
  if (cond.onlyWhenTagPresent && !state.activeTags.includes(cond.onlyWhenTagPresent)) {
    svc.branchDecisionByStage[stage.id] = false
    return false
  }
  if (cond.skipIfZeroOpenSlots && (stage.stageKind ?? 'slot-fill') === 'slot-fill' && svc.catalog) {
    const preScan = scanWorkspaceOpenSlots({
      workspaceDir: state.stagedDir,
      blueprint: svc.blueprint,
      stageId: stage.id,
      catalog: svc.catalog,
      includeMissingLinkReport: false,
      adapter: svc.adapter,
    })
    if (preScan.totalOpenSlots === 0) {
      svc.branchDecisionByStage[stage.id] = false
      return false
    }
  }
  svc.branchDecisionByStage[stage.id] = true
  return true
}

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
      !existsSync(join(targetWorkspaceDir, request.blueprint.platform.profileRelPath ?? 'config/profile.json'))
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
