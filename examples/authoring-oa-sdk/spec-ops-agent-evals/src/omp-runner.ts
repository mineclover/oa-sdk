/**
 * Oh-My-Pi (`omp`) headless runner & Google AI Ultra Gemini OAuth probe
 * for the 8 diverse `md-meta` authoring cases with Langfuse Cloud tracing/scoring.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AIMessage, BaseMessage, HumanMessage } from '@langchain/core/messages'
import {
  DEFAULT_BENCHMARK_MODEL,
  gradeIsolatedWorkspace,
  stageIsolatedWorkspace,
  writeAgentOutputsSafely,
  type AuthorAgentOutput,
  type AuthorAgentUsage,
  type GradeResult,
} from '../../spec-ops/authoring-bench.js'
import {
  formatGateRemediationFeedback,
  type AuthoringQualityMode,
  type ReasoningEffortLevel,
} from './model-routing.js'
import { type DiverseAuthoringCase } from './authoring-cases.js'
import type { EvalEnvironmentConfig } from './env-loader.js'
import { filterCases } from './langchain-runner.js'
import {
  createNoopLangfuseTelemetry,
  type LangfuseTelemetrySession,
} from './langfuse-telemetry.js'
import {
  OMP_GEMINI_OAUTH_MODELS,
  mapEffortToOmpThinking,
  resolveOrchestrationLadder,
  type ProviderProfile,
} from './orchestration.js'
import {
  AuthorOutputZodSchema,
  buildCaseInitialMessages,
  buildSuiteSummary,
  parseRawJsonPreservingEmbeddedFences,
  type EvalAttemptReport,
  type EvalCaseTrialReport,
  type EvalSuiteReport,
  type MockModelInvoker,
} from './shared-llm.js'

export interface OmpEnvironmentProbe {
  readonly installed: boolean
  readonly binaryPath?: string
  readonly version?: string
  readonly agentDirExists: boolean
  readonly googleOAuthProvider: 'google-ai-ultra'
  readonly googleOAuthConfigured: boolean
  readonly antigravityCliConfigured: boolean
  readonly configuredProviders: readonly string[]
  readonly googleOAuthModels: readonly string[]
  readonly loginHint: string
}

export interface OmpEvalOptions {
  readonly env?: EvalEnvironmentConfig
  readonly telemetry?: LangfuseTelemetrySession
  readonly mockInvoker?: MockModelInvoker
  readonly ompBin?: string
  readonly provider?: string
  readonly providerProfile?: ProviderProfile
  readonly routingMode?: 'fixed' | 'tiered'
  readonly qualityMode?: AuthoringQualityMode
  readonly model?: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly caseIds?: readonly string[]
  readonly runs?: number
  readonly maxRetries?: number
  readonly label?: string
  readonly verifyLangfuse?: boolean
  readonly autoShutdownTelemetry?: boolean
}

export function resolveOmpBinaryPath(explicitPath?: string): string | undefined {
  const candidates = [
    ...(explicitPath ? [explicitPath] : []),
    ...(process.env.OMP_BIN ? [process.env.OMP_BIN] : []),
    join(homedir(), '.local/bin/omp'),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  const whichRes = spawnSync('which', ['omp'], { encoding: 'utf8' })
  if (whichRes.status === 0 && whichRes.stdout.trim()) {
    return whichRes.stdout.trim().split(/\r?\n/)[0]
  }
  return undefined
}

/**
 * Inspects local Oh-My-Pi installation & provider readiness without EVER reading or
 * exposing raw credential blobs (`auth_credentials.data` / `salt` are strictly untouched).
 */
export function probeOmpEnvironment(explicitBin?: string): OmpEnvironmentProbe {
  const binaryPath = resolveOmpBinaryPath(explicitBin)
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.omp/agent')
  const agentDbPath = join(agentDir, 'agent.db')

  let version: string | undefined
  if (binaryPath) {
    const vRes = spawnSync(binaryPath, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
    })
    if (vRes.status === 0) {
      version = vRes.stdout.trim().split(/\r?\n/)[0]
    }
  }

  let configuredProviders: string[] = []
  if (existsSync(agentDbPath)) {
    // Read ONLY provider, credential_type, disabled_cause via python sqlite3 (NEVER select `data` or `salt`).
    const py = spawnSync(
      'python3',
      [
        '-c',
        `import sqlite3, json, sys
con = sqlite3.connect(sys.argv[1])
rows = con.execute("SELECT provider, disabled_cause FROM auth_credentials").fetchall()
active = sorted(set(r[0] for r in rows if not r[1]))
print(json.dumps(active))`,
        agentDbPath,
      ],
      { encoding: 'utf8', timeout: 5000 },
    )
    if (py.status === 0 && py.stdout.trim()) {
      try {
        configuredProviders = JSON.parse(py.stdout.trim()) as string[]
      } catch {
        configuredProviders = []
      }
    }
  }

  return {
    installed: Boolean(binaryPath),
    ...(binaryPath ? { binaryPath } : {}),
    ...(version ? { version } : {}),
    agentDirExists: existsSync(agentDir),
    googleOAuthProvider: 'google-ai-ultra',
    googleOAuthConfigured: configuredProviders.includes('google-ai-ultra'),
    antigravityCliConfigured: configuredProviders.includes('antigravity-cli'),
    configuredProviders,
    googleOAuthModels: OMP_GEMINI_OAUTH_MODELS.map((m) => m.id),
    loginHint: `${binaryPath ?? 'omp'} login google-ai-ultra`,
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (
          part &&
          typeof part === 'object' &&
          'type' in part &&
          part.type === 'text' &&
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

function extractOmpUsage(usage: unknown): AuthorAgentUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined
  const u = usage as Record<string, unknown>
  const input = typeof u.input === 'number' ? u.input : undefined
  const output = typeof u.output === 'number' ? u.output : undefined
  const cacheRead = typeof u.cacheRead === 'number' ? u.cacheRead : 0
  const totalTokens =
    typeof u.totalTokens === 'number'
      ? u.totalTokens
      : input !== undefined && output !== undefined
        ? input + output
        : undefined
  if (input === undefined && output === undefined && totalTokens === undefined) {
    return undefined
  }
  return {
    ...(input !== undefined ? { promptTokens: input + cacheRead } : {}),
    ...(output !== undefined ? { completionTokens: output } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

export function parseOmpJsonEventStream(stdout: string): {
  readonly rawText: string
  readonly usage?: AuthorAgentUsage
  readonly errorMessage?: string
} {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)

  let lastAssistantText = ''
  let lastUsage: AuthorAgentUsage | undefined
  let lastError: string | undefined

  for (const line of lines) {
    if (!line.startsWith('{')) continue
    try {
      const ev = JSON.parse(line) as {
        type?: string
        message?: {
          role?: string
          content?: unknown
          usage?: unknown
          stopReason?: string
          errorMessage?: string
        }
      }
      if (
        (ev.type === 'message_end' || ev.type === 'turn_end') &&
        ev.message?.role === 'assistant'
      ) {
        const text = extractTextFromContent(ev.message.content).trim()
        if (text) lastAssistantText = text
        const u = extractOmpUsage(ev.message.usage)
        if (u) lastUsage = u
        if (ev.message.errorMessage) {
          lastError = ev.message.errorMessage
        }
      }
    } catch {
      // Ignore non-JSON preamble/diagnostic lines
    }
  }

  if (lastAssistantText) {
    return {
      rawText: lastAssistantText,
      ...(lastUsage ? { usage: lastUsage } : {}),
      ...(lastError ? { errorMessage: lastError } : {}),
    }
  }

  return {
    rawText: stdout.trim(),
    ...(lastError ? { errorMessage: lastError } : {}),
  }
}

function serializeConversationForOmp(messages: readonly BaseMessage[]): {
  readonly systemPrompt: string
  readonly userTurnInput: string
} {
  const systemParts: string[] = []
  const dialogueParts: string[] = []

  for (const msg of messages) {
    const role = msg.getType()
    const content =
      typeof msg.content === 'string'
        ? msg.content
        : JSON.stringify(msg.content)
    if (role === 'system') {
      systemParts.push(content)
    } else if (role === 'human') {
      dialogueParts.push(`### USER REQUEST\n${content}`)
    } else if (role === 'ai') {
      dialogueParts.push(`### PREVIOUS ASSISTANT JSON OUTPUT\n${content}`)
    }
  }

  return {
    systemPrompt: systemParts.join('\n\n'),
    userTurnInput: dialogueParts.join('\n\n---\n\n'),
  }
}

export async function invokeOmpHeadless(params: {
  readonly ompBin: string
  readonly stagedSpecOpsDir: string
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortLevel
  readonly messages: readonly BaseMessage[]
  readonly env?: EvalEnvironmentConfig
}): Promise<AuthorAgentOutput> {
  const { systemPrompt, userTurnInput } = serializeConversationForOmp(
    params.messages,
  )
  const thinking = mapEffortToOmpThinking(params.model, params.reasoningEffort)
  const modelArg = params.model.includes('/')
    ? params.model
    : `${params.provider}/${params.model}`

  const cliArgs = [
    '-p',
    '--mode',
    'json',
    '--no-tools',
    '--no-session',
    '--cwd',
    params.stagedSpecOpsDir,
    '--provider',
    params.provider,
    '--model',
    modelArg,
    '--thinking',
    thinking,
    '--system-prompt',
    systemPrompt,
  ]

  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  if (params.provider === 'openai' && params.env?.openaiApiKey) {
    childEnv.OPENAI_API_KEY = params.env.openaiApiKey
    if (params.env.openaiBaseUrl) {
      childEnv.OPENAI_BASE_URL = params.env.openaiBaseUrl
    }
  }

  const { code, stdout, stderr } = await new Promise<{
    code: number | null
    stdout: string
    stderr: string
  }>((resolvePromise, rejectPromise) => {
    const child = spawn(params.ompBin, cliArgs, {
      cwd: params.stagedSpecOpsDir,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    child.stdout.on('data', (c: Buffer) => outChunks.push(c))
    child.stderr.on('data', (c: Buffer) => errChunks.push(c))

    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      rejectPromise(
        new Error(`omp headless timed out after 120000ms (${modelArg})`),
      )
    }, 120_000)

    child.on('error', (err) => {
      clearTimeout(timer)
      rejectPromise(err)
    })
    child.on('close', (exitCode) => {
      clearTimeout(timer)
      resolvePromise({
        code: exitCode,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      })
    })

    child.stdin.write(userTurnInput)
    child.stdin.end()
  })

  const extracted = parseOmpJsonEventStream(stdout)
  if (code !== 0 && !extracted.rawText) {
    throw new Error(
      `omp exited with code ${String(code)} (${modelArg}): ${extracted.errorMessage ?? stderr.slice(0, 400)}`,
    )
  }
  if (!extracted.rawText) {
    throw new Error(
      `omp returned empty output (${modelArg}): ${extracted.errorMessage ?? stderr.slice(0, 400)}`,
    )
  }

  const parsedRaw = parseRawJsonPreservingEmbeddedFences(extracted.rawText)
  const validated = AuthorOutputZodSchema.parse(parsedRaw)
  return {
    files: validated.files.map((f) => ({ path: f.path, content: f.content })),
    ...(typeof validated.summary === 'string'
      ? { summary: validated.summary }
      : {}),
    ...(extracted.usage ? { usage: extracted.usage } : {}),
  }
}

export async function runOmpEvalSuite(
  options: OmpEvalOptions,
): Promise<EvalSuiteReport> {
  const runs = options.runs ?? 1
  const maxRetries = options.maxRetries ?? 2
  const routingMode = options.routingMode ?? 'tiered'
  const qualityMode = options.qualityMode ?? 'balanced'
  const providerProfile: ProviderProfile =
    options.providerProfile ??
    (options.provider === 'google-ai-ultra'
      ? 'omp-gemini-oauth'
      : 'openai-gpt6')
  const fixedProvider =
    options.provider ??
    (providerProfile === 'omp-gemini-oauth' ? 'google-ai-ultra' : 'openai')
  const fixedModel =
    options.model ??
    (fixedProvider === 'google-ai-ultra'
      ? 'gemini-4-neon'
      : DEFAULT_BENCHMARK_MODEL)
  const label =
    options.label ??
    (routingMode === 'tiered'
      ? `omp-${providerProfile}-${qualityMode}`
      : `omp-${fixedProvider}-${fixedModel}`)

  const cases = filterCases(options.caseIds)
  if (cases.length === 0) {
    throw new Error('No matching authoring cases selected for omp eval')
  }

  let ompBin: string | undefined
  if (!options.mockInvoker) {
    ompBin = resolveOmpBinaryPath(options.ompBin)
    if (!ompBin) {
      throw new Error(
        'Oh-My-Pi (`omp`) binary not found. Install via: curl -fsSL https://omp.sh/install | sh -s -- --binary',
      )
    }
    if (fixedProvider === 'google-ai-ultra' || providerProfile === 'omp-gemini-oauth') {
      const probe = probeOmpEnvironment(ompBin)
      if (!probe.googleOAuthConfigured) {
        throw new Error(
          `omp provider "google-ai-ultra" is not signed in yet. Run interactively in your terminal first: ${probe.loginHint}`,
        )
      }
    }
  }

  const telemetry = options.telemetry ?? createNoopLangfuseTelemetry()
  const batchId = `${label}-${Date.now()}`
  const batchStartedIso = new Date(Date.now() - 1000).toISOString()

  const callsByModel: Record<string, number> = {}
  const failureCodeCounts: Record<string, number> = {}
  const trials: EvalCaseTrialReport[] = []

  for (const authoringCase of cases) {
    const plan =
      routingMode === 'tiered'
        ? resolveOrchestrationLadder({
            stage: authoringCase.stage,
            criticality: authoringCase.criticality,
            qualityMode,
            providerProfile,
            preferredRuntime: 'omp',
          })
        : {
            providerProfile,
            primaryRuntime: 'omp' as const,
            tier: 1 as const,
            rationale: 'fixed-omp-model',
            steps: [
              {
                runtime: 'omp' as const,
                provider: fixedProvider,
                model: fixedModel,
                ...(options.reasoningEffort
                  ? { reasoningEffort: options.reasoningEffort }
                  : {}),
              },
            ],
          }

    const primaryStep = plan.steps[0]!

    for (let trialIndex = 1; trialIndex <= runs; trialIndex += 1) {
      const { tempRoot, stagedSpecOpsDir } = stageIsolatedWorkspace()
      try {
        const seeded = authoringCase.seedWorkspace?.(stagedSpecOpsDir)
        const messages: BaseMessage[] = buildCaseInitialMessages(
          authoringCase,
          stagedSpecOpsDir,
          seeded?.initialDiagnostics,
        )

        const traced = await telemetry.runTracedTrial(
          {
            batchId,
            framework: 'omp',
            routingMode,
            qualityMode,
            caseId: authoringCase.id,
            category: authoringCase.category,
            primaryModel: `${primaryStep.provider}/${primaryStep.model}`,
            label,
          },
          async ({ getTraceId }) => {
            const attempts: EvalAttemptReport[] = []
            let lastGrade: GradeResult | undefined

            for (let attempt = 1; attempt <= 1 + maxRetries; attempt += 1) {
              const step =
                plan.steps[Math.min(attempt - 1, plan.steps.length - 1)]!
              const attemptEffort =
                options.reasoningEffort ?? step.reasoningEffort
              const modelKey = `${step.provider}/${step.model}`
              callsByModel[modelKey] = (callsByModel[modelKey] ?? 0) + 1

              console.error(
                `[eval:omp:${label}] [${modelKey} effort=${attemptEffort ?? 'default'}] ${authoringCase.id} trial=${trialIndex}/${runs} attempt=${attempt}/${1 + maxRetries}...`,
              )

              const t0 = Date.now()
              const output = options.mockInvoker
                ? await options.mockInvoker({
                    framework: 'omp',
                    caseId: authoringCase.id,
                    attempt,
                    provider: step.provider,
                    model: step.model,
                    reasoningEffort: attemptEffort,
                    messages,
                  })
                : await invokeOmpHeadless({
                    ompBin: ompBin!,
                    stagedSpecOpsDir,
                    provider: step.provider,
                    model: step.model,
                    reasoningEffort: attemptEffort,
                    messages,
                    env: options.env,
                  })
              const durationMs = Date.now() - t0

              const writtenFiles = writeAgentOutputsSafely(
                stagedSpecOpsDir,
                output.files,
              )
              const grade = gradeIsolatedWorkspace(stagedSpecOpsDir, authoringCase)
              lastGrade = grade

              for (const code of grade.failureCodes) {
                failureCodeCounts[code] = (failureCodeCounts[code] ?? 0) + 1
              }

              console.error(
                `[eval:omp:${label}] [${modelKey}] ${authoringCase.id} attempt=${attempt} passed=${grade.passed} ms=${durationMs}${grade.failureCodes.length ? ` codes=${grade.failureCodes.join(',')}` : ''}`,
              )

              attempts.push({
                attempt,
                providerUsed: step.provider,
                modelUsed: step.model,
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

              if (grade.passed || attempt >= 1 + maxRetries) {
                break
              }

              messages.push(
                new AIMessage(
                  JSON.stringify({
                    summary: output.summary,
                    files: output.files,
                  }),
                ),
              )
              messages.push(
                new HumanMessage(
                  formatGateRemediationFeedback(
                    grade.diagnostics,
                    grade.failureCodes,
                  ),
                ),
              )
            }

            const traceId = getTraceId()
            const firstShotPassed = attempts[0]?.passed === true
            const finalPassed = attempts[attempts.length - 1]?.passed === true
            const escalated = attempts.some(
              (a) =>
                a.modelUsed !== primaryStep.model ||
                a.providerUsed !== primaryStep.provider,
            )
            const totalDurationMs = attempts.reduce(
              (acc, a) => acc + a.durationMs,
              0,
            )

            if (lastGrade) {
              await telemetry.recordTrialScores({
                traceId,
                framework: 'omp',
                caseId: authoringCase.id,
                primaryModel: `${primaryStep.provider}/${primaryStep.model}`,
                finalModel: `${attempts[attempts.length - 1]?.providerUsed ?? primaryStep.provider}/${attempts[attempts.length - 1]?.modelUsed ?? primaryStep.model}`,
                firstShotPassed,
                finalPassed,
                escalated,
                attempts: attempts.length,
                totalDurationMs,
                lastGrade,
              })
            }

            return {
              attempts,
              firstShotPassed,
              finalPassed,
              escalated,
              traceId,
            }
          },
        )

        trials.push({
          caseId: authoringCase.id,
          category: authoringCase.category,
          trialIndex,
          primaryModel: `${primaryStep.provider}/${primaryStep.model}`,
          escalated: traced.result.escalated,
          firstShotPassed: traced.result.firstShotPassed,
          finalPassed: traced.result.finalPassed,
          ...(traced.traceId ?? traced.result.traceId
            ? { langfuseTraceId: traced.traceId ?? traced.result.traceId }
            : {}),
          attempts: traced.result.attempts,
        })
      } finally {
        rmSync(tempRoot, { recursive: true, force: true })
      }
    }
  }

  let langfuseVerification
  const autoShutdown = options.autoShutdownTelemetry !== false
  if (telemetry.enabled && options.verifyLangfuse !== false && autoShutdown) {
    await telemetry.flushAndShutdown()
    const expectedIds = trials
      .map((t) => t.langfuseTraceId)
      .filter((x): x is string => Boolean(x))
    langfuseVerification = await telemetry.verifyCloudIngestion({
      fromStartTime: batchStartedIso,
      expectedTraceIds: expectedIds,
    })
  } else if (telemetry.enabled && autoShutdown) {
    await telemetry.flushAndShutdown()
  }

  return buildSuiteSummary({
    label,
    framework: 'omp',
    routingMode,
    qualityMode,
    model:
      options.model ??
      (routingMode === 'tiered'
        ? `omp:${providerProfile}:${qualityMode}`
        : `${fixedProvider}/${fixedModel}`),
    reasoningEffort: options.reasoningEffort,
    trials,
    callsByModel,
    failureCodeCounts,
    langfuseVerification,
  })
}
