/**
 * Stage Execution Steps, Non-Slot Transport Executors, Branch Conditions & Gate Filters for Procedure DAGs.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { type RequestContext } from '@mastra/core/request-context'
import { createStep } from '@mastra/core/workflows'
import { z } from 'zod'
import { type AuthorAgentUsage } from '../../spec-ops/authoring-bench.js'
import {
  type DagRuntimeServices,
  type DagStageSummary,
  DagStageSummaryZodSchema,
  DagTokenSchema,
  type ProcedureDagState,
  ProcedureDagStateSchema,
} from './dag-schemas.js'
import {
  formatMissingLinkRemediationFeedback,
  type MissingLinkGateReport,
} from './missing-link-gate.js'
import { resolveModelLadder } from './model-routing.js'
import { scanWorkspaceOpenSlots, sliceUpstreamContext } from './open-slot-scanner.js'
import {
  type ProcedureStageSpec,
  type SlotFillPatchProposal,
} from './procedure-blueprint.js'
import { applySlotFillProposal } from './slot-fill-apply.js'
import {
  buildSlotFillPromptMessages,
  invokeVercelAiSdkSlotFill,
} from './slot-fill-prompt.js'
import {
  type ProcedureFillAttemptRecord,
  type ProcedureStageResumeInput,
  type ProcedureStageSuspendPayload,
  StageFillAttemptRecordZodSchema,
} from './slot-fill-schemas.js'
import {
  assertSafeArtifactIsolationPath,
  type CorrelationEnvelope,
  executeAgentDelegationTransport,
  executeCliJsonTransport,
  executePmDispatchEvalTransport,
  executeStdioMcpTool,
  runMeetingLedgerMdHitlSyncAndVerify,
  type StandardReturnEnvelopeSummary,
  type TailoredWorkPacketSummary,
} from './transport-executors.js'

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

export function collectFilesRecursive(rootDir: string, prefix = ''): string[] {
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

export async function executeNonSlotStage(params: {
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
    const cwd = cli.cwd
      ? assertSafeArtifactIsolationPath(interpolateTemplateValue(cli.cwd, contextVars))
      : state.artifactDir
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
    const cwd = mcp.cwd
      ? assertSafeArtifactIsolationPath(interpolateTemplateValue(mcp.cwd, contextVars))
      : state.artifactDir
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
  const approved =
    stage.approvalGate === 'hitl' ? Boolean(resumeData?.approved && hitlRes.ok) : hitlRes.ok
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

export function isMissingLinkReportCleanForStage(params: {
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
        relevant.push(
          `[orphan] ${orphan.identity ?? orphan.label} (${orphan.recipeId}) is completely disconnected`,
        )
      }
    }
  }

  return {
    passed: relevant.length === 0,
    relevantDiagnostics: relevant,
  }
}

export function getDagServices(
  requestContext: RequestContext<{ dagServices: DagRuntimeServices }>,
): DagRuntimeServices {
  const svc = requestContext.get('dagServices')
  if (!svc) {
    throw new Error('Missing dagServices in Mastra RequestContext')
  }
  return svc
}

export function buildStageExecutionStep(
  stage: ProcedureStageSpec,
  strata: readonly (readonly string[])[],
) {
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
          : Boolean(
              postScan &&
                postScan.totalOpenSlots === 0 &&
                (postScan.missingLinkReport?.passed ?? true),
            )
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
        currentScan.totalOpenSlots === 0 && initialStageGate.passed && mode !== 'manual'
      let remediationFeedback = !initialStageGate.passed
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
        passed = applyErrors.length === 0 && postScan.totalOpenSlots === 0 && passedMissingLink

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
        remediationFeedback = feedbackParts.length > 0 ? feedbackParts.join('\n\n') : undefined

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

export function buildStageSkipStep(stage: ProcedureStageSpec) {
  return createStep({
    id: `${stage.id}__skip`,
    inputSchema: DagTokenSchema,
    outputSchema: DagStageSummaryZodSchema,
    stateSchema: ProcedureDagStateSchema,
    execute: async ({ state, requestContext }) => {
      const svc = getDagServices(requestContext as never)
      const reason =
        stage.condition?.onlyWhenTagPresent &&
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

export function evaluateStageBranchCondition(params: {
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
