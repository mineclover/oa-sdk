/**
 * Authoring Document Mastra Workflow Steps & Isolated Workspace Staging Helpers.
 */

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
import { createStep, createWorkflow } from '@mastra/core/workflows'
import { z } from 'zod'
import {
  gradeIsolatedWorkspace,
  stageIsolatedWorkspace,
  writeAgentOutputsSafely,
  type AuthoringBenchTask,
  type GradeResult,
} from '../../spec-ops/authoring-bench.js'
import { invokeVercelAiSdkAuthor } from './aisdk-runner.js'
import {
  type AuthoringTurnMessage,
  extractTurnMessageText,
  type MockModelInvoker,
} from './authoring-eval-core.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import { type LangfuseTelemetrySession } from './langfuse-telemetry.js'
import {
  evaluateMissingLinkGate,
  formatMissingLinkRemediationFeedback,
} from './missing-link-gate.js'
import {
  formatGateRemediationFeedback,
  type AuthoringCriticality,
  type AuthoringTaskStage,
} from './model-routing.js'
import {
  buildLayeredAuthoringPrompt,
  synthesizeMinimalRecipeSpecimen,
} from './prompt-architecture.js'
import {
  DEFAULT_SPEC_OPS_DIR,
  inspectWorkspaceRecipes,
  resolveRecipeForRequest,
} from './recipe-studio.js'
import {
  type AuthorExecutionContext,
  AuthorFinalResultSchema,
  AuthorLoopStateSchema,
  type AuthorSuspendPayload,
  type FilePreview,
} from './studio-workflow-types.js'
import { type StudioWorkspaceDescriptor } from './workspace-registry.js'

export function buildFreeformAuthorTask(params: {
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

export function stageStudioWorkspace(params: {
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

export function copySafeArtifactsToTarget(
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

export function buildAuthorWorkflowSteps(deps: {
  readonly authorContexts: Map<string, AuthorExecutionContext>
  readonly telemetry: LangfuseTelemetrySession
  readonly env?: EvalEnvironmentConfig
  readonly mockAuthorInvoker?: MockModelInvoker
}) {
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
      const ctx = deps.authorContexts.get(inputData.runId)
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
          ...(layered.system ? [{ role: 'system' as const, content: layered.system }] : []),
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
      const ctx = deps.authorContexts.get(inputData.runId)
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
      const output = await deps.telemetry.traceGeneration(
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
          const res = deps.mockAuthorInvoker
            ? await deps.mockAuthorInvoker({
                framework: 'mastra',
                caseId: ctx.task.id,
                attempt: nextAttempt,
                model: attemptModel,
                reasoningEffort: attemptEffort,
                messages: ctx.messages,
              })
            : await invokeVercelAiSdkAuthor({
                apiKey: deps.env!.openaiApiKey,
                baseUrl: deps.env!.openaiBaseUrl,
                model: attemptModel,
                reasoningEffort: attemptEffort,
                messages: ctx.messages,
                functionId: `studio-author:${ctx.task.id}:${attemptModel}`,
              })
          return {
            output: res,
            usage: res.usage,
            summary: res.summary ?? `files:${res.files.map((f) => f.path).join(',')}`,
          }
        },
      )
      const durationMs = Date.now() - t0

      const writtenFiles = writeAgentOutputsSafely(ctx.stagedSpecOpsDir, output.files)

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
        remediationText = formatGateRemediationFeedback(grade.diagnostics, grade.failureCodes)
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
        firstShotPassed: nextAttempt === 1 ? grade.passed : inputData.firstShotPassed,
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
      const ctx = deps.authorContexts.get(inputData.runId)
      if (!ctx) throw new Error(`Missing author context for run ${inputData.runId}`)

      if (!resumeData) {
        const filePreviews: FilePreview[] = inputData.lastWrittenFiles.map((rel) => ({
          path: rel,
          content: existsSync(join(ctx.stagedSpecOpsDir, rel))
            ? readFileSync(join(ctx.stagedSpecOpsDir, rel), 'utf8')
            : '',
        }))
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
          ...(resumeData.reviewerNote ? { reviewerNote: resumeData.reviewerNote } : {}),
        }
      } finally {
        deps.authorContexts.delete(inputData.runId)
        rmSync(ctx.tempRoot, { recursive: true, force: true })
      }
    },
  })

  const workflow = createWorkflow({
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
      async ({ inputData }) => inputData.passed || inputData.attempt >= inputData.maxAttempts,
    )
    .then(editorialApprovalStep)
    .commit()

  return {
    resolveRecipeStep,
    authorAndGradeStep,
    editorialApprovalStep,
    workflow,
  }
}
