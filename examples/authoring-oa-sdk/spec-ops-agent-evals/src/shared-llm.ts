/**
 * Shared LangChain ChatOpenAI factory and `BaseMessage` adapters for
 * LangChain & LangGraph evaluation runners.
 *
 * Framework-neutral types, Zod contracts, routing plans, and suite summaries
 * are re-exported from `./authoring-eval-core.js` so production Mastra/AI SDK
 * modules do not need to import `@langchain/*`.
 */

import {
  AIMessage,
  BaseMessage,
  HumanMessage,
  SystemMessage,
} from '@langchain/core/messages'
import type { RunnableConfig } from '@langchain/core/runnables'
import { ChatOpenAI } from '@langchain/openai'
import type {
  AuthorAgentOutput,
  AuthorAgentUsage,
} from '../../spec-ops/authoring-bench.js'
import type { DiverseAuthoringCase } from './authoring-cases.js'
import {
  AuthorOutputZodSchema,
  buildCaseInitialPromptParts,
  parseRawJsonPreservingEmbeddedFences,
} from './authoring-eval-core.js'
import {
  clampReasoningEffortForModel,
  type ReasoningEffortLevel,
} from './model-routing.js'

export {
  AuthorFileZodSchema,
  AuthorOutputZodSchema,
  type AuthoringTurnMessage,
  buildCaseInitialModelMessages,
  buildCaseInitialPromptParts,
  buildSuiteSummary,
  type EvalAttemptReport,
  type EvalCaseTrialReport,
  type EvalFrameworkId,
  type EvalSuiteReport,
  extractTurnMessageText,
  filterCases,
  type FrameworkEvalOptions,
  type GradeResult,
  isLegacyTypedMessage,
  type LegacyTypedMessageLike,
  type MockInvokeParams,
  type MockModelInvoker,
  parseRawJsonPreservingEmbeddedFences,
  resolveRoutingPlan,
  toAiSdkMessages,
} from './authoring-eval-core.js'

export function createChatOpenAiAuthorModel(params: {
  readonly apiKey: string
  readonly baseUrl: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
}): ChatOpenAI {
  const clampedEffort = params.reasoningEffort
    ? clampReasoningEffortForModel(params.model, params.reasoningEffort)
    : undefined

  return new ChatOpenAI({
    apiKey: params.apiKey,
    model: params.model,
    timeout: 120_000,
    maxRetries: 1,
    modelKwargs: {
      response_format: { type: 'json_object' },
    },
    configuration: {
      baseURL: params.baseUrl,
    },
    ...(clampedEffort ? { reasoning: { effort: clampedEffort } } : {}),
  })
}

export function extractAiMessageText(message: AIMessage): string {
  if (typeof message.content === 'string') {
    return message.content
  }
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (typeof part === 'string') return part
        if (
          part &&
          typeof part === 'object' &&
          'text' in part &&
          typeof part.text === 'string'
        ) {
          return part.text
        }
        return ''
      })
      .join('')
  }
  return ''
}

export function extractUsageFromAiMessage(
  message: AIMessage,
): AuthorAgentUsage | undefined {
  const u = message.usage_metadata
  if (u) {
    const outDetails = u.output_token_details as
      | Record<string, unknown>
      | undefined
    const reasoning =
      typeof outDetails?.reasoning === 'number'
        ? outDetails.reasoning
        : undefined
    return {
      promptTokens: u.input_tokens,
      completionTokens: u.output_tokens,
      totalTokens: u.total_tokens,
      ...(typeof reasoning === 'number' ? { reasoningTokens: reasoning } : {}),
    }
  }
  const legacy = (
    message.response_metadata as
      | {
          tokenUsage?: {
            promptTokens?: number
            completionTokens?: number
            totalTokens?: number
          }
        }
      | undefined
  )?.tokenUsage
  if (!legacy) return undefined
  return {
    ...(typeof legacy.promptTokens === 'number'
      ? { promptTokens: legacy.promptTokens }
      : {}),
    ...(typeof legacy.completionTokens === 'number'
      ? { completionTokens: legacy.completionTokens }
      : {}),
    ...(typeof legacy.totalTokens === 'number'
      ? { totalTokens: legacy.totalTokens }
      : {}),
  }
}

export async function parseAuthorAiMessage(
  message: AIMessage,
): Promise<AuthorAgentOutput> {
  const rawText = extractAiMessageText(message).trim()
  if (!rawText) {
    throw new Error('Model returned empty completion text')
  }
  const parsedRaw = parseRawJsonPreservingEmbeddedFences(rawText)
  const validated = AuthorOutputZodSchema.parse(parsedRaw)
  const usage = extractUsageFromAiMessage(message)
  return {
    files: validated.files.map((f) => ({ path: f.path, content: f.content })),
    ...(typeof validated.summary === 'string'
      ? { summary: validated.summary }
      : {}),
    ...(usage ? { usage } : {}),
  }
}

export function buildCaseInitialMessages(
  authoringCase: DiverseAuthoringCase,
  stagedSpecOpsDir: string,
  initialDiagnostics?: readonly string[],
): BaseMessage[] {
  const { systemPrompt, userPrompt } = buildCaseInitialPromptParts(
    authoringCase,
    stagedSpecOpsDir,
    initialDiagnostics,
  )
  return [new SystemMessage(systemPrompt), new HumanMessage(userPrompt)]
}

export function selectCases(_caseIds?: readonly string[]): readonly DiverseAuthoringCase[] {
  return []
}

export type LangChainInvokeConfig = RunnableConfig
