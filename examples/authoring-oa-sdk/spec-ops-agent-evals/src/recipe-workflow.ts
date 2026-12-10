/**
 * Recipe Drafting, `meta profile sync-marker` Audit Loop & Approval Mastra Workflow Steps.
 */

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createStep, createWorkflow } from '@mastra/core/workflows'
import { generateText, Output } from 'ai'
import { z } from 'zod'
import { type AuthorAgentUsage } from '../../spec-ops/authoring-bench.js'
import {
  createVercelOpenAiModel,
  extractAiSdkUsage,
  toAiSdkMessages,
} from './aisdk-runner.js'
import {
  type AuthoringTurnMessage,
  parseRawJsonPreservingEmbeddedFences,
} from './authoring-eval-core.js'
import { copySafeArtifactsToTarget } from './author-workflow.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import { type LangfuseTelemetrySession } from './langfuse-telemetry.js'
import {
  clampReasoningEffortForModel,
  type ReasoningEffortLevel,
} from './model-routing.js'
import {
  buildRecipeDraftMessages,
  RecipeGenerationResultZodSchema,
  type RecipeGenerationResult,
  runSyncMarkerCompileAndAudit,
  scaffoldSampleDocFromRecipe,
  writeMarkerProfileFile,
} from './recipe-studio.js'
import {
  type MockRecipeInvoker,
  type RecipeExecutionContext,
  RecipeFinalResultSchema,
  RecipeLoopStateSchema,
  RecipeSampleVerifiedSchema,
  type RecipeSuspendPayload,
} from './studio-workflow-types.js'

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

export function buildRecipeWorkflowSteps(deps: {
  readonly recipeContexts: Map<string, RecipeExecutionContext>
  readonly telemetry: LangfuseTelemetrySession
  readonly env?: EvalEnvironmentConfig
  readonly mockRecipeInvoker?: MockRecipeInvoker
}) {
  const draftAndCompileStep = createStep({
    id: 'draft_and_compile_recipe',
    inputSchema: RecipeLoopStateSchema,
    outputSchema: RecipeLoopStateSchema,
    execute: async ({ inputData }) => {
      const ctx = deps.recipeContexts.get(inputData.runId)
      if (!ctx) throw new Error(`Missing recipe context for run ${inputData.runId}`)

      const nextAttempt = inputData.attempt + 1
      const stepSpec = ctx.steps[Math.min(nextAttempt - 1, ctx.steps.length - 1)]!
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

      const drafted = await deps.telemetry.traceGeneration(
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
          const res = deps.mockRecipeInvoker
            ? await deps.mockRecipeInvoker({
                recipeId: ctx.recipeId,
                attempt: nextAttempt,
                model: attemptModel,
                reasoningEffort: attemptEffort,
                messages,
              })
            : await invokeVercelAiSdkRecipeDraft({
                apiKey: deps.env!.openaiApiKey,
                baseUrl: deps.env!.openaiBaseUrl,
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
      const ctx = deps.recipeContexts.get(inputData.runId)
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
      const ctx = deps.recipeContexts.get(inputData.runId)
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
          markerProfileJson: JSON.stringify(ctx.lastGeneration.markerProfile, null, 2),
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
          ...(resumeData.reviewerNote ? { reviewerNote: resumeData.reviewerNote } : {}),
        }
      } finally {
        deps.recipeContexts.delete(inputData.runId)
        rmSync(ctx.tempRoot, { recursive: true, force: true })
      }
    },
  })

  const workflow = createWorkflow({
    id: 'studio-create-recipe',
    inputSchema: RecipeLoopStateSchema,
    outputSchema: RecipeFinalResultSchema,
  })
    .dountil(
      draftAndCompileStep,
      async ({ inputData }) => inputData.aligned || inputData.attempt >= inputData.maxAttempts,
    )
    .then(scaffoldSampleStep)
    .then(approveRecipeStep)
    .commit()

  return {
    draftAndCompileStep,
    scaffoldSampleStep,
    approveRecipeStep,
    workflow,
  }
}
