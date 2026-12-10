/**
 * Unified Authoring Agent Orchestration Layer:
 * Unifies `direct`, `langchain`, `langgraph`, and `omp` (Oh-My-Pi + `google-ai-ultra` Gemini OAuth)
 * under stage/criticality-aware escalation ladders governed by the 4-gate spec pipeline.
 */

import {
  resolveModelLadder,
  type AuthoringCriticality,
  type AuthoringQualityMode,
  type AuthoringTaskStage,
  type ReasoningEffortLevel,
} from './model-routing.js'

export type OrchestrationRuntime =
  | 'direct'
  | 'langchain'
  | 'langgraph'
  | 'ai-sdk'
  | 'mastra'
  | 'omp'

export type ProviderProfile =
  | 'openai-gpt6'
  | 'omp-gemini-oauth'
  | 'hybrid-openai-gemini'

export type OmpThinkingLevel =
  | 'off'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'

export interface OrchestrationStep {
  readonly runtime: OrchestrationRuntime
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly ompThinking?: OmpThinkingLevel
}

export interface OrchestrationLadderDecision {
  readonly providerProfile: ProviderProfile
  readonly primaryRuntime: OrchestrationRuntime
  readonly tier: 1 | 2 | 3
  readonly steps: readonly OrchestrationStep[]
  readonly rationale: string
}

/**
 * Exact release models verified in `@oh-my-pi/pi-catalog@19.4.10` (`google-ai-ultra.kdl`)
 * for `omp login google-ai-ultra` (PKCE + DPoP 7-day per-user quota grant).
 */
export const OMP_GEMINI_OAUTH_MODELS = [
  {
    id: 'gemini-3.5-flash-lite',
    tier: 1 as const,
    role: 'Fast & quota-efficient (Tier 1)',
    supportedEfforts: ['minimal', 'low', 'medium', 'high'] as const,
    defaultThinking: 'low' as const,
  },
  {
    id: 'gemini-4-carbon',
    tier: 2 as const,
    role: 'Balanced multi-file & design authoring (Tier 2)',
    supportedEfforts: ['low', 'medium', 'high'] as const,
    defaultThinking: 'medium' as const,
  },
  {
    id: 'gemini-4-neon',
    tier: 2 as const,
    role: 'Default AI Ultra flagship (Tier 2/3)',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'] as const,
    defaultThinking: 'medium' as const,
  },
  {
    id: 'gemini-4-hydrogen',
    tier: 3 as const,
    role: 'High-stakes governance & complex cross-ref (Tier 3)',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'] as const,
    defaultThinking: 'high' as const,
  },
] as const

export interface OrchestrationRuntimeSpec {
  readonly runtime: OrchestrationRuntime
  readonly packageOrBinary: string
  readonly loopPattern: string
  readonly telemetry: string
  readonly strengths: string
  readonly recommendedWhen: string
}

export const ORCHESTRATION_RUNTIME_CATALOG: readonly OrchestrationRuntimeSpec[] = [
  {
    runtime: 'direct',
    packageOrBinary: '../spec-ops/authoring-bench.ts + src/direct-runner.ts',
    loopPattern: 'Linear retry loop with gate remediation hints (OpenAI Chat Completions)',
    telemetry: 'Langfuse Cloud OTel outer trace + 9 programmatic v3 scores',
    strengths: 'Zero agent-framework overhead, exact parameter/effort baseline',
    recommendedWhen: 'Fast CI regression baselines & model/effort tuning',
  },
  {
    runtime: 'ai-sdk',
    packageOrBinary: 'ai@7 + @ai-sdk/openai@4 (Output.object)',
    loopPattern: 'Type-safe generateText + Output.object schema + remediation retry loop',
    telemetry: 'experimental_telemetry OTel spans + Langfuse v3 scores',
    strengths: 'Cleanest provider-neutral LLM invocation, zero schema impedance',
    recommendedWhen: 'Lightweight web/UI streaming & structured JSON spec drafting',
  },
  {
    runtime: 'mastra',
    packageOrBinary: '@mastra/core@1 (Agent + Workflow .dountil + suspend/resume) + AI SDK v7',
    loopPattern: 'Typed Zod step workflow (.dountil) + optional HITL suspend/resume editorial gate',
    telemetry: 'Langfuse OTel wrapper + 9 programmatic v3 scores',
    strengths: 'TypeScript-native workflow state, native HITL editorial pause/resume, structuredOutput',
    recommendedWhen: 'Production TypeScript writing & review pipelines requiring editorial HITL gates',
  },
  {
    runtime: 'langchain',
    packageOrBinary: '@langchain/core + @langchain/openai + @langfuse/langchain',
    loopPattern: 'RunnableSequence + ChatOpenAI + embedded-fence-safe Zod parser',
    telemetry: 'Langfuse OTel CallbackHandler + 9 programmatic v3 scores',
    strengths: 'Ecosystem interoperability, standardized chain tracing',
    recommendedWhen: 'Single-turn/linear structured JSON authoring with LangChain callbacks',
  },
  {
    runtime: 'langgraph',
    packageOrBinary: '@langchain/langgraph StateGraph',
    loopPattern:
      '4-node StateGraph (route_tier -> author_doc -> evaluate_gates -> conditional prepare_remediation)',
    telemetry: 'Per-node OTel spans + Langfuse v3 scores + retry lineage',
    strengths: 'Explicit cyclic state machine, conditional self-healing & tier escalation',
    recommendedWhen: 'Complex cyclic multi-file pipelines needing graph-level state auditing',
  },
  {
    runtime: 'omp',
    packageOrBinary: 'omp CLI (optional coding/OAuth worker)',
    loopPattern:
      'Isolated headless CLI sub-worker (-p --mode json --no-tools --no-session)',
    telemetry: 'Outer Langfuse OTel observation + inner assistant token usage + 9 v3 scores',
    strengths:
      'Coding-agent CLI compatibility when external OAuth subscription plans apply',
    recommendedWhen:
      'Optional external CLI bridge (not recommended as primary non-coding writing runtime)',
  },
]

export function mapEffortToOmpThinking(
  model: string,
  effort?: ReasoningEffortLevel,
): OmpThinkingLevel {
  const isFlashLite = model.includes('flash-lite')
  const isGeminiUltra =
    model.startsWith('gemini-') &&
    (model.includes('gemini-4') || isFlashLite)

  if (!effort) {
    if (isFlashLite) return 'low'
    if (model.includes('gemini-4-hydrogen')) return 'high'
    if (model.includes('gemini-4')) return 'medium'
    return 'off'
  }

  if (effort === 'none') {
    if (isFlashLite) return 'minimal' // flash-lite rejects 'off'/'none' (requires at least minimal)
    if (isGeminiUltra || model === 'gpt-6.2-sol') return 'low' // gemini-4-* accepts low..high/xhigh
    return 'off'
  }

  return effort
}

export function resolveOrchestrationLadder(input: {
  readonly stage: AuthoringTaskStage
  readonly criticality?: AuthoringCriticality
  readonly qualityMode?: AuthoringQualityMode
  readonly providerProfile?: ProviderProfile
  readonly preferredRuntime?: OrchestrationRuntime
}): OrchestrationLadderDecision {
  const criticality = input.criticality ?? 'standard'
  const qualityMode = input.qualityMode ?? 'balanced'
  const providerProfile = input.providerProfile ?? 'openai-gpt6'
  const preferredRuntime = input.preferredRuntime ?? 'langgraph'

  const baseDecision = resolveModelLadder({
    stage: input.stage,
    criticality,
    qualityOverride: qualityMode,
  })

  if (providerProfile === 'openai-gpt6') {
    return {
      providerProfile,
      primaryRuntime: preferredRuntime,
      tier: baseDecision.tier,
      steps: baseDecision.ladderSteps.map((s) => ({
        runtime: preferredRuntime,
        provider: 'openai',
        model: s.model,
        reasoningEffort: s.reasoningEffort,
        ompThinking: mapEffortToOmpThinking(s.model, s.reasoningEffort),
      })),
      rationale: `${baseDecision.rationale} [runtime=${preferredRuntime}, profile=openai-gpt6]`,
    }
  }

  if (providerProfile === 'omp-gemini-oauth') {
    if (baseDecision.tier === 3) {
      return {
        providerProfile,
        primaryRuntime: 'omp',
        tier: 3,
        steps: [
          {
            runtime: 'omp',
            provider: 'google-ai-ultra',
            model: 'gemini-4-hydrogen',
            reasoningEffort: 'high',
            ompThinking: 'high',
          },
        ],
        rationale: `Governance/critical "${input.stage}" (${criticality}) routes directly to omp(google-ai-ultra/gemini-4-hydrogen@high).`,
      }
    }
    if (baseDecision.tier === 1) {
      return {
        providerProfile,
        primaryRuntime: 'omp',
        tier: 1,
        steps: [
          {
            runtime: 'omp',
            provider: 'google-ai-ultra',
            model: 'gemini-3.5-flash-lite',
            reasoningEffort: 'low',
            ompThinking: 'low',
          },
          {
            runtime: 'omp',
            provider: 'google-ai-ultra',
            model: 'gemini-4-carbon',
            reasoningEffort: 'medium',
            ompThinking: 'medium',
          },
          {
            runtime: 'omp',
            provider: 'google-ai-ultra',
            model: 'gemini-4-hydrogen',
            reasoningEffort: 'high',
            ompThinking: 'high',
          },
        ],
        rationale: `Routine/cost-first "${input.stage}" starts on quota-saving gemini-3.5-flash-lite@low and escalates Carbon -> Hydrogen via omp OAuth.`,
      }
    }
    return {
      providerProfile,
      primaryRuntime: 'omp',
      tier: 2,
      steps: [
        {
          runtime: 'omp',
          provider: 'google-ai-ultra',
          model: 'gemini-4-carbon',
          reasoningEffort: 'low',
          ompThinking: 'low',
        },
        {
          runtime: 'omp',
          provider: 'google-ai-ultra',
          model: 'gemini-4-hydrogen',
          reasoningEffort: 'high',
          ompThinking: 'high',
        },
      ],
      rationale: `Balanced multi-file "${input.stage}" (${criticality}) starts on gemini-4-carbon@low and escalates to gemini-4-hydrogen@high via omp OAuth.`,
    }
  }

  // hybrid-openai-gemini: Fast zero-thinking OpenAI Luna Tier 1 -> Google AI Ultra Carbon recovery -> OpenAI Sol flagship
  if (baseDecision.tier === 3) {
    return {
      providerProfile,
      primaryRuntime: preferredRuntime,
      tier: 3,
      steps: [
        {
          runtime: preferredRuntime,
          provider: 'openai',
          model: 'gpt-6.2-sol',
          reasoningEffort: 'medium',
          ompThinking: 'medium',
        },
      ],
      rationale: `Hybrid profile routes critical governance "${input.stage}" directly to gpt-6.2-sol@medium.`,
    }
  }

  if (baseDecision.tier === 1) {
    return {
      providerProfile,
      primaryRuntime: preferredRuntime,
      tier: 1,
      steps: [
        {
          runtime: preferredRuntime,
          provider: 'openai',
          model: 'gpt-6-luna',
          reasoningEffort: 'none',
          ompThinking: 'off',
        },
        {
          runtime: 'omp',
          provider: 'google-ai-ultra',
          model: 'gemini-4-carbon',
          reasoningEffort: 'medium',
          ompThinking: 'medium',
        },
        {
          runtime: preferredRuntime,
          provider: 'openai',
          model: 'gpt-6.2-sol',
          reasoningEffort: 'medium',
          ompThinking: 'medium',
        },
      ],
      rationale: `Hybrid Tier 1 starts on gpt-6-luna@none (~7s, 0 rtok) and cross-escalates to omp(google-ai-ultra/gemini-4-carbon) -> gpt-6.2-sol@medium on gate failure.`,
    }
  }

  return {
    providerProfile,
    primaryRuntime: 'omp',
    tier: 2,
    steps: [
      {
        runtime: 'omp',
        provider: 'google-ai-ultra',
        model: 'gemini-4-carbon',
        reasoningEffort: 'low',
        ompThinking: 'low',
      },
      {
        runtime: preferredRuntime,
        provider: 'openai',
        model: 'gpt-6.2-sol',
        reasoningEffort: 'medium',
        ompThinking: 'medium',
      },
    ],
    rationale: `Hybrid Tier 2 delegates design/multi-doc drafting to omp(google-ai-ultra/gemini-4-carbon) and falls back to gpt-6.2-sol@medium.`,
  }
}
