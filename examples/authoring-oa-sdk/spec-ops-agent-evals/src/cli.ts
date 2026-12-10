/**
 * Unified CLI for LangChain + LangGraph + Langfuse Cloud spec-ops authoring evaluation.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type {
  AuthoringQualityMode,
  ReasoningEffortLevel,
} from './model-routing.js'
import { runAiSdkEvalSuite } from './aisdk-runner.js'
import { runDirectEvalSuite } from './direct-runner.js'
import {
  loadEvalEnvironment,
  summarizeEvalEnvironment,
} from './env-loader.js'
import { runLangChainEvalSuite } from './langchain-runner.js'
import {
  createNoopLangfuseTelemetry,
  initLangfuseTelemetry,
} from './langfuse-telemetry.js'
import { runLangGraphEvalSuite } from './langgraph-runner.js'
import { runMastraEvalSuite } from './mastra-runner.js'
import { probeOmpEnvironment, runOmpEvalSuite } from './omp-runner.js'
import type { ProviderProfile } from './orchestration.js'
import type { EvalFrameworkId, EvalSuiteReport } from './shared-llm.js'

interface CliArgs {
  framework:
    | 'direct'
    | 'langchain'
    | 'langgraph'
    | 'ai-sdk'
    | 'mastra'
    | 'omp'
    | 'both'
    | 'matrix'
    | 'all'
  routingMode: 'fixed' | 'tiered'
  qualityMode: AuthoringQualityMode
  provider?: string
  providerProfile?: ProviderProfile
  ompBin?: string
  probeOmp: boolean
  model?: string
  reasoningEffort?: ReasoningEffortLevel
  caseIds?: string[]
  runs: number
  maxRetries: number
  enableLangfuse: boolean
  verifyLangfuse: boolean
  openaiEnvFile?: string
  langfuseEnvFile?: string
  outPath?: string
  label?: string
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    framework: 'langgraph',
    routingMode: 'tiered',
    qualityMode: 'balanced',
    probeOmp: false,
    runs: 1,
    maxRetries: 2,
    enableLangfuse: true,
    verifyLangfuse: true,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!
    const next = argv[i + 1]
    if (a === '--framework' && next) {
      if (
        next === 'direct' ||
        next === 'langchain' ||
        next === 'langgraph' ||
        next === 'ai-sdk' ||
        next === 'mastra' ||
        next === 'omp' ||
        next === 'both' ||
        next === 'matrix' ||
        next === 'all'
      ) {
        args.framework = next
      } else {
        throw new Error(`Invalid --framework "${next}"`)
      }
      i += 1
    } else if (a === '--probe-omp') {
      args.probeOmp = true
    } else if (a === '--provider' && next) {
      args.provider = next
      i += 1
    } else if (a === '--provider-profile' && next) {
      if (
        next === 'openai-gpt6' ||
        next === 'omp-gemini-oauth' ||
        next === 'hybrid-openai-gemini'
      ) {
        args.providerProfile = next
      } else {
        throw new Error(`Invalid --provider-profile "${next}"`)
      }
      i += 1
    } else if (a === '--omp-bin' && next) {
      args.ompBin = next
      i += 1
    } else if (a === '--routing' && next) {
      args.routingMode = next === 'fixed' ? 'fixed' : 'tiered'
      i += 1
    } else if (a === '--quality' && next) {
      if (
        next === 'cost-first' ||
        next === 'balanced' ||
        next === 'high-quality'
      ) {
        args.qualityMode = next
      }
      i += 1
    } else if (a === '--model' && next) {
      args.model = next
      i += 1
    } else if (a === '--effort' && next) {
      if (
        next === 'none' ||
        next === 'low' ||
        next === 'medium' ||
        next === 'high'
      ) {
        args.reasoningEffort = next
      } else {
        throw new Error(`Invalid --effort "${next}"`)
      }
      i += 1
    } else if (a === '--cases' && next) {
      args.caseIds = next.split(',').map((s) => s.trim()).filter(Boolean)
      i += 1
    } else if (a === '--runs' && next) {
      args.runs = Math.max(1, Number(next) || 1)
      i += 1
    } else if (a === '--retries' && next) {
      args.maxRetries = Math.max(0, Number(next) || 0)
      i += 1
    } else if (a === '--langfuse') {
      args.enableLangfuse = true
    } else if (a === '--no-langfuse') {
      args.enableLangfuse = false
      args.verifyLangfuse = false
    } else if (a === '--verify-langfuse') {
      args.verifyLangfuse = true
    } else if (a === '--no-verify-langfuse') {
      args.verifyLangfuse = false
    } else if (a === '--openai-env' && next) {
      args.openaiEnvFile = next
      i += 1
    } else if (a === '--langfuse-env' && next) {
      args.langfuseEnvFile = next
      i += 1
    } else if (a === '--out' && next) {
      args.outPath = next
      i += 1
    } else if (a === '--label' && next) {
      args.label = next
      i += 1
    }
  }
  return args
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.probeOmp) {
    console.log(JSON.stringify(probeOmpEnvironment(args.ompBin), null, 2))
    return
  }

  const requireOpenAi =
    args.framework !== 'omp' ||
    (args.provider !== 'google-ai-ultra' &&
      args.providerProfile !== 'omp-gemini-oauth')

  const env = loadEvalEnvironment({
    openaiEnvFile: args.openaiEnvFile,
    langfuseEnvFile: args.langfuseEnvFile,
    disableLangfuse: !args.enableLangfuse,
    requireOpenAi,
  })
  const safeEnv = summarizeEvalEnvironment(env)
  console.error(`[env] ${JSON.stringify(safeEnv)}`)

  const frameworks: EvalFrameworkId[] =
    args.framework === 'all'
      ? ['direct', 'langchain', 'langgraph', 'ai-sdk', 'mastra']
      : args.framework === 'matrix'
        ? ['direct', 'langchain', 'langgraph', 'mastra']
        : args.framework === 'both'
          ? ['langchain', 'langgraph']
          : [args.framework]

  const telemetry = env.langfuse.enabled
    ? initLangfuseTelemetry(env)
    : createNoopLangfuseTelemetry()
  const startedAtIso = new Date(Date.now() - 1000).toISOString()

  const reports: EvalSuiteReport[] = []
  for (const fw of frameworks) {
    const isLast = fw === frameworks[frameworks.length - 1]
    const common = {
      env,
      telemetry,
      routingMode: args.routingMode,
      qualityMode: args.qualityMode,
      ...(args.model ? { model: args.model } : {}),
      ...(args.reasoningEffort
        ? { reasoningEffort: args.reasoningEffort }
        : {}),
      ...(args.caseIds ? { caseIds: args.caseIds } : {}),
      runs: args.runs,
      maxRetries: args.maxRetries,
      verifyLangfuse: frameworks.length === 1 ? args.verifyLangfuse : false,
      autoShutdownTelemetry: isLast && frameworks.length === 1,
      ...(args.label
        ? {
            label:
              frameworks.length > 1 ? `${args.label}-${fw}` : args.label,
          }
        : {}),
    }

    const report =
      fw === 'direct'
        ? await runDirectEvalSuite(common)
        : fw === 'langchain'
          ? await runLangChainEvalSuite(common)
          : fw === 'langgraph'
            ? await runLangGraphEvalSuite(common)
            : fw === 'ai-sdk'
              ? await runAiSdkEvalSuite(common)
              : fw === 'mastra'
                ? await runMastraEvalSuite(common)
                : await runOmpEvalSuite({
                    ...common,
                    ...(args.ompBin ? { ompBin: args.ompBin } : {}),
                    ...(args.provider ? { provider: args.provider } : {}),
                    ...(args.providerProfile
                      ? { providerProfile: args.providerProfile }
                      : {}),
                  })
    reports.push(report)
  }

  let combinedVerification
  if (frameworks.length > 1 && telemetry.enabled) {
    await telemetry.flushAndShutdown()
    if (args.verifyLangfuse) {
      const expectedTraceIds = reports
        .flatMap((r) => r.langfuseTraceIds)
        .filter(Boolean)
      combinedVerification = await telemetry.verifyCloudIngestion({
        fromStartTime: startedAtIso,
        expectedTraceIds,
      })
    }
  }

  const output =
    reports.length === 1
      ? { environment: safeEnv, ...reports[0] }
      : {
          environment: safeEnv,
          ...(combinedVerification
            ? { langfuseVerification: combinedVerification }
            : {}),
          reports,
        }
  const json = JSON.stringify(output, null, 2)
  if (args.outPath) {
    mkdirSync(dirname(resolve(args.outPath)), { recursive: true })
    writeFileSync(resolve(args.outPath), `${json}\n`, 'utf8')
  }
  console.log(json)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
