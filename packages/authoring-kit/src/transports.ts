/**
 * Standardized 4-Transport Executors, Correlation Envelope, and Zero-Root-Pollution Guards
 * implementing `novel-engine-ts/docs/SPEC-ORCHESTRATION-PIPELINE-INTEGRATION.md` (`v2.21`).
 *
 * Transports:
 *   - Transport A: Domain-Opaque L2 PM Protocol (`dispatchCompilePacket` / `dispatchEvaluateReturn`)
 *   - Transport B: Subprocess JSON CLI (`writing-cli`, `novel-cli`, `meeting-cli`, `md-workbench`)
 *   - Transport C: Isolated STDIO MCP JSON-RPC 2.0 (`novel-mcp`, `writing-mcp`, `meeting-mcp`)
 *   - Transport D: `.md` SSOT Async HITL (`meeting-cli ledger sync` -> `verify`) & Dashboard SSE Relay
 *
 * Zero `@langchain/*` imports; zero new npm dependencies.
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { z } from 'zod'
import {
  type AuthCredential,
  type AuthEngine,
  AuthError,
  type AuthPrincipal,
  attachCredentialToEnv,
  attachCredentialToHeaders,
  attachCredentialToJsonRpcParams,
  DEFAULT_AUTH_ENV_VAR,
} from '@oa-sdk/auth-gateway/auth'

const JsonPayloadZodSchema = z.unknown()
const JsonRpcMessageZodSchema = z.record(z.string(), z.unknown())
const SseChunkTextZodSchema = z.string()

function extractStringErrorField(value: unknown): string | undefined {
  if (value !== null && typeof value === 'object' && 'error' in value) {
    const err = (value as { error?: unknown }).error
    return typeof err === 'string' ? err : undefined
  }
  return undefined
}

export const DEFAULT_NOVEL_ENGINE_ROOT =
  process.env.NOVEL_ENGINE_ROOT ?? '/Users/junwoobang/workflow/writing-workspace/novel-engine-ts'

export const DEFAULT_GOOGLE_TOOLS_ROOT =
  process.env.GOOGLE_TOOLS_ROOT ?? '/Users/junwoobang/workflow/google-tools'

export const DEFAULT_MD_META_CORE_ENTRY =
  process.env.MD_META_CORE_ENTRY ??
  '/Users/junwoobang/workflow/spec-management-platform/packages/md-meta-core/dist/index.js'

export type BuiltinCliTransportBinaryId =
  | 'writing-cli'
  | 'novel-cli'
  | 'meeting-cli'
  | 'md-workbench'

export type CliTransportBinaryId = BuiltinCliTransportBinaryId | (string & {})

export type BuiltinMcpTransportServerId = 'novel-mcp' | 'writing-mcp' | 'meeting-mcp'

export type McpTransportServerId = BuiltinMcpTransportServerId | (string & {})

export function resolveCliBinaryBundlePath(
  binary: CliTransportBinaryId,
  customBinaries?: Readonly<Record<string, string>>,
): string {
  if (customBinaries?.[binary]) {
    return resolve(customBinaries[binary]!)
  }
  const novelRoot = process.env.NOVEL_ENGINE_ROOT ?? DEFAULT_NOVEL_ENGINE_ROOT
  const googleRoot = process.env.GOOGLE_TOOLS_ROOT ?? DEFAULT_GOOGLE_TOOLS_ROOT
  switch (binary) {
    case 'writing-cli':
      return join(novelRoot, 'packages/cli/dist/writing-cli.mjs')
    case 'novel-cli':
      return join(novelRoot, 'packages/cli/dist/novel-cli.mjs')
    case 'meeting-cli':
      return join(novelRoot, 'packages/meeting-engine/dist/meeting-cli.mjs')
    case 'md-workbench':
      return join(googleRoot, 'scripts/md-workbench.mjs')
    default:
      return resolve(binary)
  }
}

export function resolveMcpServerBundlePath(
  server: McpTransportServerId,
  customServers?: Readonly<Record<string, string>>,
): string {
  if (customServers?.[server]) {
    return resolve(customServers[server]!)
  }
  const novelRoot = process.env.NOVEL_ENGINE_ROOT ?? DEFAULT_NOVEL_ENGINE_ROOT
  switch (server) {
    case 'novel-mcp':
      return join(novelRoot, 'packages/mcp/dist/novel-mcp.mjs')
    case 'writing-mcp':
      return join(novelRoot, 'packages/mcp/dist/writing-mcp.mjs')
    case 'meeting-mcp':
      return join(novelRoot, 'packages/meeting-engine/dist/meeting-mcp.mjs')
    default:
      return resolve(server)
  }
}

export interface CorrelationEnvelope {
  readonly runId: string
  readonly workflowId: string
  readonly processId: string
  readonly meetingId?: string
  readonly traceId?: string
}

/**
 * Enforces Zero Root Pollution (`SPEC-ORCHESTRATION-PIPELINE-INTEGRATION.md` §5 #4):
 * forbids writing generated artifacts or meeting ledgers directly into `novel-engine-ts/`
 * or `google-tools/` repositories unless isolated under `artifacts/runs/...`.
 */
export function assertSafeArtifactIsolationPath(
  targetPath: string,
  extraProtectedRoots?: readonly string[],
): string {
  const absTarget = resolve(targetPath)
  const forbiddenRoots = [
    resolve(process.env.NOVEL_ENGINE_ROOT ?? DEFAULT_NOVEL_ENGINE_ROOT),
    resolve(process.env.GOOGLE_TOOLS_ROOT ?? DEFAULT_GOOGLE_TOOLS_ROOT),
    ...(extraProtectedRoots ?? []).map((r) => resolve(r)),
  ]

  for (const root of forbiddenRoots) {
    const rel = relative(root, absTarget).replace(/\\/g, '/')
    const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
    if (inside && !rel.startsWith('artifacts/runs/')) {
      throw new Error(
        `Zero Root Pollution violation: refusing artifact/ledger write inside protected repo root '${root}' at '${absTarget}'. Use an isolated temp directory or '<repo>/artifacts/runs/<runId>/'.`,
      )
    }
  }
  return absTarget
}

export function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false
    }
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]'
    )
  } catch {
    return false
  }
}

// ============================================================================
// Transport A — Domain-Opaque L2 PM Protocol
// ============================================================================

export interface TailoredWorkPacketSummary {
  readonly packet_id?: string
  readonly process_id: string
  readonly domain?: string
  readonly [key: string]: unknown
}

export interface StandardReturnEnvelopeSummary {
  readonly packet_id?: string
  readonly process_id?: string
  readonly deliverable_markdown?: string
  readonly structured_payload?: Record<string, unknown>
  readonly [key: string]: unknown
}

export interface TwoAxisConformanceReport {
  readonly conformance: 'MATCHED' | 'PARTIAL' | 'MISMATCH'
  readonly build_gate: {
    readonly status: 'READY' | 'HELD'
    readonly reasons?: readonly string[]
  }
  readonly existing_render?: {
    readonly freshness: 'CURRENT' | 'STALE' | 'NONE'
  }
  readonly issues?: readonly unknown[]
  readonly [key: string]: unknown
}

export interface PmDomainEngineBridge {
  dispatchCompilePacket(
    domain: string,
    input: Record<string, unknown>,
  ): Promise<TailoredWorkPacketSummary> | TailoredWorkPacketSummary
  dispatchEvaluateReturn(
    domain: string,
    packet: TailoredWorkPacketSummary,
    envelope: StandardReturnEnvelopeSummary,
  ): Promise<TwoAxisConformanceReport> | TwoAxisConformanceReport
}

export interface PmDispatchEvalResult {
  readonly passed: boolean
  readonly domain: string
  readonly packet: TailoredWorkPacketSummary
  readonly envelope: StandardReturnEnvelopeSummary
  readonly report: TwoAxisConformanceReport
  readonly failureReason?: string
}

/**
 * Executes a 2-step Domain-Opaque L2 PM dispatch + 2-axis evaluation cycle,
 * stamping `process_id = correlation.processId` and enforcing `MATCHED` + `READY` fail-closed.
 */
export async function executePmDispatchEvalTransport(params: {
  readonly domain: string
  readonly bridge: PmDomainEngineBridge
  readonly correlation: CorrelationEnvelope
  readonly input: Record<string, unknown>
  readonly producer: (packet: TailoredWorkPacketSummary) => Promise<StandardReturnEnvelopeSummary> | StandardReturnEnvelopeSummary
}): Promise<PmDispatchEvalResult> {
  const stampedInput: Record<string, unknown> = {
    ...params.input,
    process_id: params.correlation.processId,
    correlation_id: params.correlation.runId,
  }
  const compiled = await params.bridge.dispatchCompilePacket(params.domain, stampedInput)
  const packet: TailoredWorkPacketSummary = {
    ...compiled,
    process_id: compiled.process_id || params.correlation.processId,
  }

  const envelope = await params.producer(packet)
  const normalizedEnvelope: StandardReturnEnvelopeSummary = {
    ...envelope,
    process_id: envelope.process_id ?? packet.process_id,
    ...(packet.packet_id && !envelope.packet_id ? { packet_id: packet.packet_id } : {}),
  }

  const report = await params.bridge.dispatchEvaluateReturn(
    params.domain,
    packet,
    normalizedEnvelope,
  )

  const passed =
    report.conformance === 'MATCHED' && report.build_gate?.status === 'READY'
  const failureReason = passed
    ? undefined
    : `conformance=${report.conformance}, build_gate=${report.build_gate?.status ?? 'UNKNOWN'}${
        report.build_gate?.reasons?.length ? ` (${report.build_gate.reasons.join('; ')})` : ''
      }`

  return {
    passed,
    domain: params.domain,
    packet,
    envelope: normalizedEnvelope,
    report,
    ...(failureReason ? { failureReason } : {}),
  }
}

// ============================================================================
// Transport B — Zero-Dep ESM CLI Subprocess JSON Contract
// ============================================================================

export interface CliJsonTransportResult<T = Record<string, unknown>> {
  readonly ok: boolean
  readonly binary: CliTransportBinaryId
  readonly exitCode: number
  readonly held: boolean
  readonly blocked: boolean
  readonly data?: T
  readonly stdout: string
  readonly stderr: string
  readonly errorMessage?: string
}

function tryParseJsonFromStdout<T>(stdout: string): T | undefined {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JsonPayloadZodSchema.parse(JSON.parse(trimmed)) as T
    } catch {
      // fall through
    }
  }
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      return JsonPayloadZodSchema.parse(
        JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)),
      ) as T
    } catch {
      return undefined
    }
  }
  return undefined
}

export function executeCliJsonTransport<T extends Record<string, unknown> = Record<string, unknown>>(params: {
  readonly binary: CliTransportBinaryId
  readonly args: readonly string[]
  readonly cwd?: string
  readonly envOverrides?: Readonly<Record<string, string | undefined>>
  readonly customBinaries?: Readonly<Record<string, string>>
  readonly bundlePath?: string
  readonly pinnedMode?: boolean
  readonly failOnHeld?: boolean
  readonly timeoutMs?: number
  readonly authCredential?: AuthCredential | string | undefined
  readonly authEnvVar?: string | undefined
}): CliJsonTransportResult<T> {
  const bundlePath = params.bundlePath
    ? resolve(params.bundlePath)
    : resolveCliBinaryBundlePath(params.binary, params.customBinaries)
  if (!existsSync(bundlePath)) {
    return {
      ok: false,
      binary: params.binary,
      exitCode: 127,
      held: false,
      blocked: true,
      stdout: '',
      stderr: `CLI bundle not found: ${bundlePath}`,
      errorMessage: `CLI bundle not found: ${bundlePath}`,
    }
  }

  let childEnv: Record<string, string | undefined> = {
    ...process.env,
    ...(existsSync(DEFAULT_MD_META_CORE_ENTRY) && !process.env.MD_META_CORE_ENTRY
      ? { MD_META_CORE_ENTRY: DEFAULT_MD_META_CORE_ENTRY }
      : {}),
    ...(params.envOverrides ?? {}),
  }
  if (params.authCredential) {
    childEnv = attachCredentialToEnv(
      childEnv,
      params.authCredential,
      params.authEnvVar ?? DEFAULT_AUTH_ENV_VAR,
    )
  }

  // Enforce immutable vendor pin when running md-workbench in production/CI mode
  if (params.pinnedMode !== false) {
    delete childEnv.VIDEO_MODEL_PROJECTION_SPEC_DIR
    delete childEnv.VIDEO_MODEL_PROJECTION_PIN_PATH
  }

  let stdout = ''
  let stderr = ''
  let exitCode = 0
  let execErrMessage: string | undefined

  try {
    stdout = execFileSync(process.execPath, [bundlePath, ...params.args], {
      cwd: params.cwd ?? process.cwd(),
      env: childEnv as NodeJS.ProcessEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      timeout: params.timeoutMs ?? 60_000,
    })
  } catch (err) {
    const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer; message?: string }
    exitCode = typeof e.status === 'number' ? e.status : 1
    stdout = typeof e.stdout === 'string' ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString('utf8') : ''
    stderr = typeof e.stderr === 'string' ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString('utf8') : ''
    execErrMessage = e.message ?? 'CLI execution failed'
  }

  const data = tryParseJsonFromStdout<T>(stdout)
  const record = (data ?? {}) as Record<string, unknown>
  const buildGateStatus = (record.build_gate as { status?: unknown } | undefined)?.status
  const held =
    buildGateStatus === 'HELD' || record.status === 'HELD' || record.verdict === 'HELD'
  const blocked =
    exitCode !== 0 || record.ok === false || record.status === 'BLOCKED' || record.status === 'REJECTED'

  const ok = exitCode === 0 && !blocked && !(params.failOnHeld !== false && held)

  return {
    ok,
    binary: params.binary,
    exitCode,
    held,
    blocked,
    ...(data !== undefined ? { data } : {}),
    stdout,
    stderr,
    ...(execErrMessage && !ok ? { errorMessage: execErrMessage } : {}),
  }
}

// ============================================================================
// Transport C — Isolated STDIO MCP Client (Zero Cross-Bundle Leakage)
// ============================================================================

export interface StdioMcpToolCallResult<T = Record<string, unknown>> {
  readonly ok: boolean
  readonly server: McpTransportServerId
  readonly toolName: string
  readonly isError: boolean
  readonly data?: T
  readonly rawText?: string
  readonly error?: string
}

export interface McpTransportAuthOptions {
  readonly engine?: AuthEngine | undefined
  readonly credential?: AuthCredential | string | undefined
  readonly principal?: AuthPrincipal | undefined
  readonly tenant?: string | undefined
  readonly envVarName?: string | undefined
  readonly injectJsonRpcMeta?: boolean | undefined
  readonly attenuateChildToken?: boolean | undefined
  readonly childTokenTtlSec?: number | undefined
}

function normalizeAuthCredentialInput(
  cred: AuthCredential | string | undefined,
): AuthCredential | undefined {
  if (!cred) return undefined
  if (typeof cred === 'string') {
    const trimmed = cred.trim()
    if (!trimmed) return undefined
    return {
      scheme: trimmed.startsWith('oa1.') ? 'signed-token' : 'bearer',
      token: trimmed,
    }
  }
  return cred
}

/**
 * Spawns ONE isolated STDIO MCP server (`novel-mcp` | `writing-mcp` | `meeting-mcp`),
 * executes `initialize` -> `notifications/initialized` -> `tools/call`, parses the JSON payload,
 * and cleans up the subprocess without allowing cross-server leakage.
 *
 * When `params.auth` is provided:
 *   - If `auth.engine` is set, locally enforces `mcp:tools:call:<toolName>` + `allowServers`/`allowTools`/`denyTools`
 *     fail-closed BEFORE spawning the subprocess.
 *   - Forwards `auth.credential` (or a freshly attenuated short-lived child token when `attenuateChildToken: true`)
 *     via subprocess env (`OA_AUTH_TOKEN` by default) and optionally JSON-RPC `params._meta.authorization`.
 */
export async function executeStdioMcpTool<
  T extends Record<string, unknown> = Record<string, unknown>,
>(params: {
  readonly server: McpTransportServerId
  readonly toolName: string
  readonly arguments?: Readonly<Record<string, unknown>>
  readonly cwd?: string
  readonly envOverrides?: Readonly<Record<string, string | undefined>>
  readonly customServers?: Readonly<Record<string, string>>
  readonly bundlePath?: string
  readonly timeoutMs?: number
  readonly auth?: McpTransportAuthOptions | undefined
}): Promise<StdioMcpToolCallResult<T>> {
  let outboundCredential: AuthCredential | string | undefined = params.auth?.credential
  if (params.auth?.engine) {
    const authRequest = {
      surface: 'mcp' as const,
      action: 'tools/call',
      requiredScopes: [`mcp:tools:call:${params.toolName}`],
      ...(params.auth.tenant ? { tenant: params.auth.tenant } : {}),
      resource: `mcp:tool:${params.toolName}`,
      mcp: {
        operation: 'tools-call' as const,
        serverId: params.server,
        toolName: params.toolName,
      },
    }
    let principal: AuthPrincipal
    try {
      if (params.auth.principal) {
        const decision = await params.auth.engine.authorizePrincipal(
          params.auth.principal,
          authRequest,
        )
        if (!decision.allowed || !decision.principal) {
          throw new AuthError({
            code: decision.code ?? 'TOOL_DENIED',
            message: decision.reason ?? `MCP tool '${params.toolName}' denied.`,
            surface: 'mcp',
          })
        }
        principal = decision.principal
      } else {
        principal = await params.auth.engine.assertAuthorized(
          normalizeAuthCredentialInput(params.auth.credential),
          authRequest,
        )
      }
      if (params.auth.attenuateChildToken) {
        outboundCredential = await params.auth.engine.attenuateToken(principal, {
          surfaces: ['mcp'],
          scopes: ['mcp:connect', `mcp:tools:call:${params.toolName}`],
          ...(params.auth.tenant ? { tenants: [params.auth.tenant] } : {}),
          mcp: {
            allowServers: [params.server],
            allowTools: [params.toolName],
            operations: ['connect', 'tools-call'],
          },
          ttlSec: params.auth.childTokenTtlSec ?? 60,
        })
      }
    } catch (err) {
      return {
        ok: false,
        server: params.server,
        toolName: params.toolName,
        isError: true,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  const bundlePath = params.bundlePath
    ? resolve(params.bundlePath)
    : resolveMcpServerBundlePath(params.server, params.customServers)
  if (!existsSync(bundlePath)) {
    return {
      ok: false,
      server: params.server,
      toolName: params.toolName,
      isError: true,
      error: `MCP server bundle not found: ${bundlePath}`,
    }
  }

  let childEnv: Record<string, string | undefined> = {
    ...process.env,
    ...(existsSync(DEFAULT_MD_META_CORE_ENTRY) && !process.env.MD_META_CORE_ENTRY
      ? { MD_META_CORE_ENTRY: DEFAULT_MD_META_CORE_ENTRY }
      : {}),
    ...(params.envOverrides ?? {}),
  }
  if (outboundCredential) {
    childEnv = attachCredentialToEnv(
      childEnv,
      outboundCredential,
      params.auth?.envVarName ?? DEFAULT_AUTH_ENV_VAR,
    )
  }

  return await new Promise<StdioMcpToolCallResult<T>>((resolvePromise) => {
    const child = spawn(process.execPath, [bundlePath], {
      cwd: params.cwd ?? process.cwd(),
      env: childEnv as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let settled = false
    let stdoutBuf = ''
    let stderrBuf = ''
    let sentCall = false
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    child.stdin.on('error', () => {
      // Ignore EPIPE if child exits before stdin write finishes
    })

    const cleanup = () => {
      try {
        if (!child.stdin.destroyed) {
          child.stdin.end()
        }
      } catch {
        // ignore
      }
      if (child.exitCode === null && child.signalCode === null && !child.killed) {
        child.kill('SIGTERM')
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL')
            } catch {
              // ignore
            }
          }
        }, 1_500)
        killTimer.unref()
      }
    }

    const finish = (res: StdioMcpToolCallResult<T>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanup()
      resolvePromise(res)
    }

    const timer = setTimeout(() => {
      finish({
        ok: false,
        server: params.server,
        toolName: params.toolName,
        isError: true,
        error: `MCP stdio timeout after ${params.timeoutMs ?? 20_000}ms (stderr=${stderrBuf.slice(0, 300)})`,
      })
    }, params.timeoutMs ?? 20_000)

    const sendJsonRpc = (payload: Record<string, unknown>) => {
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      }
    }

    child.stderr.on('data', (chunk) => {
      stderrBuf += Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk)
    })

    child.on('error', (err) => {
      finish({
        ok: false,
        server: params.server,
        toolName: params.toolName,
        isError: true,
        error: err.message,
      })
    })

    child.on('close', (code) => {
      stderrBuf += stderrDecoder.end()
      if (!settled) {
        finish({
          ok: false,
          server: params.server,
          toolName: params.toolName,
          isError: true,
          error: `MCP server exited prematurely (code=${code ?? 'null'}, stderr=${stderrBuf.slice(0, 300)})`,
        })
      }
    })

    child.stdout.on('data', (chunk) => {
      stdoutBuf += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk)
      const lines = stdoutBuf.split('\n')
      stdoutBuf = lines.pop() ?? ''

      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line) continue
        let msg: Record<string, unknown>
        try {
          msg = JsonRpcMessageZodSchema.parse(JSON.parse(line))
        } catch {
          continue
        }

        if (msg.id === 1 && !sentCall) {
          if (msg.error) {
            finish({
              ok: false,
              server: params.server,
              toolName: params.toolName,
              isError: true,
              error: `MCP initialize error: ${JSON.stringify(msg.error)}`,
            })
            return
          }
          sentCall = true
          sendJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
          const baseCallParams: Record<string, unknown> = {
            name: params.toolName,
            arguments: params.arguments ?? {},
          }
          const callParams =
            params.auth?.injectJsonRpcMeta && outboundCredential
              ? attachCredentialToJsonRpcParams(baseCallParams, outboundCredential)
              : baseCallParams
          sendJsonRpc({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: callParams,
          })
          continue
        }

        if (msg.id === 2) {
          if (msg.error) {
            finish({
              ok: false,
              server: params.server,
              toolName: params.toolName,
              isError: true,
              error: `MCP tools/call error: ${JSON.stringify(msg.error)}`,
            })
            return
          }
          const result = (msg.result ?? {}) as {
            isError?: boolean
            content?: readonly { type?: string; text?: string }[]
          }
          const rawText = result.content?.find((c) => typeof c.text === 'string')?.text
          const parsedData = rawText ? tryParseJsonFromStdout<T>(rawText) : undefined
          const toolReportedFailure =
            Boolean(result.isError) ||
            (parsedData !== undefined && (parsedData as { ok?: unknown }).ok === false)

          const parsedErrorText = extractStringErrorField(parsedData)
          finish({
            ok: !toolReportedFailure,
            server: params.server,
            toolName: params.toolName,
            isError: toolReportedFailure,
            ...(parsedData !== undefined ? { data: parsedData } : {}),
            ...(rawText !== undefined ? { rawText } : {}),
            ...(toolReportedFailure && parsedErrorText !== undefined
              ? { error: parsedErrorText }
              : toolReportedFailure && rawText
                ? { error: rawText.slice(0, 400) }
                : {}),
          })
          return
        }
      }
    })

    const baseInitParams: Record<string, unknown> = {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'oa-sdk-orchestrator', version: '1.0.0' },
    }
    const initParams =
      params.auth?.injectJsonRpcMeta && outboundCredential
        ? attachCredentialToJsonRpcParams(baseInitParams, outboundCredential)
        : baseInitParams
    sendJsonRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: initParams,
    })
  })
}

export interface StreamableHttpMcpToolCallResult<T = Record<string, unknown>> {
  readonly ok: boolean
  readonly endpointUrl: string
  readonly toolName: string
  readonly httpStatus?: number | undefined
  readonly isError: boolean
  readonly data?: T | undefined
  readonly rawText?: string | undefined
  readonly error?: string | undefined
}

/**
 * Executes an MCP 2026-07-28 Streamable HTTP `tools/call` request with optional local
 * `AuthEngine` pre-authorization, capability attenuation, and Bearer / API-Key header injection.
 */
export async function executeStreamableHttpMcpTool<
  T extends Record<string, unknown> = Record<string, unknown>,
>(params: {
  readonly endpointUrl: string
  readonly toolName: string
  readonly serverId?: string | undefined
  readonly arguments?: Readonly<Record<string, unknown>> | undefined
  readonly protocolVersion?: string | undefined
  readonly timeoutMs?: number | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly auth?: McpTransportAuthOptions | undefined
}): Promise<StreamableHttpMcpToolCallResult<T>> {
  let outboundCredential: AuthCredential | string | undefined = params.auth?.credential
  if (params.auth?.engine) {
    const authRequest = {
      surface: 'mcp' as const,
      action: 'tools/call',
      requiredScopes: [`mcp:tools:call:${params.toolName}`],
      ...(params.auth.tenant ? { tenant: params.auth.tenant } : {}),
      resource: `mcp:tool:${params.toolName}`,
      mcp: {
        operation: 'tools-call' as const,
        ...(params.serverId ? { serverId: params.serverId } : {}),
        toolName: params.toolName,
      },
    }
    try {
      let principal: AuthPrincipal
      if (params.auth.principal) {
        const decision = await params.auth.engine.authorizePrincipal(
          params.auth.principal,
          authRequest,
        )
        if (!decision.allowed || !decision.principal) {
          throw new AuthError({
            code: decision.code ?? 'TOOL_DENIED',
            message: decision.reason ?? `MCP tool '${params.toolName}' denied.`,
            surface: 'mcp',
          })
        }
        principal = decision.principal
      } else {
        principal = await params.auth.engine.assertAuthorized(
          normalizeAuthCredentialInput(params.auth.credential),
          authRequest,
        )
      }
      if (params.auth.attenuateChildToken) {
        outboundCredential = await params.auth.engine.attenuateToken(principal, {
          surfaces: ['mcp'],
          scopes: ['mcp:connect', `mcp:tools:call:${params.toolName}`],
          ...(params.auth.tenant ? { tenants: [params.auth.tenant] } : {}),
          mcp: {
            ...(params.serverId ? { allowServers: [params.serverId] } : {}),
            allowTools: [params.toolName],
            operations: ['connect', 'tools-call'],
          },
          ttlSec: params.auth.childTokenTtlSec ?? 60,
        })
      }
    } catch (err) {
      return {
        ok: false,
        endpointUrl: params.endpointUrl,
        toolName: params.toolName,
        httpStatus: err instanceof AuthError ? err.httpStatus : 403,
        isError: true,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  const fetchImpl = params.fetchImpl ?? globalThis.fetch
  const headers = new Headers({
    'content-type': 'application/json',
    accept: 'application/json',
    'mcp-protocol-version': params.protocolVersion ?? '2026-07-28',
  })
  attachCredentialToHeaders(headers, outboundCredential)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 20_000)
  try {
    const res = await fetchImpl(params.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: params.toolName,
          arguments: params.arguments ?? {},
        },
      }),
      signal: controller.signal,
    })
    const bodyText = await res.text()
    if (!res.ok) {
      return {
        ok: false,
        endpointUrl: params.endpointUrl,
        toolName: params.toolName,
        httpStatus: res.status,
        isError: true,
        rawText: bodyText,
        error: `Streamable HTTP MCP call failed with HTTP ${res.status}: ${bodyText.slice(0, 400)}`,
      }
    }
    const parsedMsg = JsonRpcMessageZodSchema.parse(JSON.parse(bodyText))
    if (parsedMsg.error) {
      return {
        ok: false,
        endpointUrl: params.endpointUrl,
        toolName: params.toolName,
        httpStatus: res.status,
        isError: true,
        rawText: bodyText,
        error: `MCP tools/call error: ${JSON.stringify(parsedMsg.error)}`,
      }
    }
    const result = (parsedMsg.result ?? {}) as {
      isError?: boolean
      structuredContent?: unknown
      content?: readonly { type?: string; text?: string }[]
    }
    const rawText = result.content?.find((c) => typeof c.text === 'string')?.text
    const parsedData =
      result.structuredContent !== undefined
        ? (result.structuredContent as T)
        : rawText
          ? tryParseJsonFromStdout<T>(rawText)
          : undefined
    const toolReportedFailure =
      Boolean(result.isError) ||
      (parsedData !== undefined && (parsedData as { ok?: unknown }).ok === false)
    const parsedErrorText = extractStringErrorField(parsedData)

    return {
      ok: !toolReportedFailure,
      endpointUrl: params.endpointUrl,
      toolName: params.toolName,
      httpStatus: res.status,
      isError: toolReportedFailure,
      ...(parsedData !== undefined ? { data: parsedData } : {}),
      ...(rawText !== undefined ? { rawText } : {}),
      ...(toolReportedFailure && parsedErrorText !== undefined
        ? { error: parsedErrorText }
        : toolReportedFailure && rawText
          ? { error: rawText.slice(0, 400) }
          : {}),
    }
  } catch (err) {
    return {
      ok: false,
      endpointUrl: params.endpointUrl,
      toolName: params.toolName,
      isError: true,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
  }
}

// ============================================================================
// Transport D — .md SSOT Async HITL (`sync -> verify`) & Dashboard SSE Relay
// ============================================================================

export interface MeetingLedgerHitlResult {
  readonly ok: boolean
  readonly ledgerDir: string
  readonly syncResult: CliJsonTransportResult
  readonly verifyResult?: CliJsonTransportResult
  readonly diagnostics: readonly unknown[]
  readonly errorMessage?: string
}

/**
 * Executes the `.md` SSOT HITL closure contract (`SPEC-ORCHESTRATION-PIPELINE-INTEGRATION.md` §3 Transport D):
 *   1) `meeting-cli ledger --action sync --dir <ledgerDir>`
 *   2) `meeting-cli ledger --action verify --dir <ledgerDir>` (using `@spec-platform/md-meta-core`)
 */
export function runMeetingLedgerMdHitlSyncAndVerify(params: {
  readonly ledgerDir: string
  readonly profilePath?: string
  readonly mdMetaCoreEntry?: string
  readonly verifyWithMdMetaCore?: boolean
}): MeetingLedgerHitlResult {
  const safeDir = assertSafeArtifactIsolationPath(params.ledgerDir)
  const envOverrides: Record<string, string | undefined> = {
    ...(params.mdMetaCoreEntry ? { MD_META_CORE_ENTRY: params.mdMetaCoreEntry } : {}),
  }

  const syncResult = executeCliJsonTransport({
    binary: 'meeting-cli',
    args: ['ledger', '--action', 'sync', '--dir', safeDir],
    envOverrides,
  })
  if (!syncResult.ok) {
    return {
      ok: false,
      ledgerDir: safeDir,
      syncResult,
      diagnostics: [],
      errorMessage: syncResult.errorMessage ?? `ledger sync failed (exit=${syncResult.exitCode})`,
    }
  }

  if (params.verifyWithMdMetaCore === false) {
    return {
      ok: true,
      ledgerDir: safeDir,
      syncResult,
      diagnostics: [],
    }
  }

  const verifyArgs = ['ledger', '--action', 'verify', '--dir', safeDir]
  if (params.profilePath) {
    verifyArgs.push('--profile', params.profilePath)
  }

  const verifyResult = executeCliJsonTransport({
    binary: 'meeting-cli',
    args: verifyArgs,
    envOverrides,
  })

  const report = (verifyResult.data?.report ?? {}) as {
    ok?: boolean
    diagnostics?: readonly unknown[]
  }
  const diagnostics = Array.isArray(report.diagnostics) ? report.diagnostics : []
  const ok = verifyResult.ok && report.ok !== false && diagnostics.length === 0

  return {
    ok,
    ledgerDir: safeDir,
    syncResult,
    verifyResult,
    diagnostics,
    ...(ok
      ? {}
      : {
          errorMessage:
            verifyResult.errorMessage ??
            `ledger verify failed (diagnostics=${diagnostics.length})`,
        }),
  }
}

/**
 * Relays SSE events from `meeting-cli dashboard` (`GET /api/events`) to a callback.
 * Restricted strictly to loopback HTTP URLs (`127.0.0.1` / `localhost`).
 */
export async function relayMeetingDashboardSse(params: {
  readonly dashboardBaseUrl: string
  readonly maxEvents?: number
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly authCredential?: AuthCredential | string | undefined
  readonly onEvent: (payload: unknown) => Promise<void> | void
}): Promise<{ readonly receivedEvents: number }> {
  if (!isLoopbackHttpUrl(params.dashboardBaseUrl)) {
    throw new Error(
      `Refused non-loopback SSE relay URL '${params.dashboardBaseUrl}'. Only localhost/127.0.0.1 is permitted.`,
    )
  }
  if (params.signal?.aborted) {
    return { receivedEvents: 0 }
  }
  const eventsUrl = `${params.dashboardBaseUrl.replace(/\/+$/, '')}/api/events`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 15_000)

  const onParentAbort = () => controller.abort()
  params.signal?.addEventListener('abort', onParentAbort, { once: true })

  let receivedEvents = 0
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    const reqHeaders = new Headers({ Accept: 'text/event-stream' })
    attachCredentialToHeaders(reqHeaders, params.authCredential)
    const res = await fetch(eventsUrl, {
      headers: reqHeaders,
      signal: controller.signal,
    })
    if (!res.ok || !res.body) {
      throw new Error(`SSE relay failed with HTTP ${res.status} from '${eventsUrl}'`)
    }

    reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += SseChunkTextZodSchema.parse(decoder.decode(value, { stream: true }))
      const frames = buffer.split('\n\n')
      buffer = frames.pop() ?? ''

      for (const frame of frames) {
        const dataLines = frame
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice('data:'.length).trim())
        if (dataLines.length === 0) continue
        const joined = dataLines.join('\n')
        let parsed: unknown = joined
        try {
          parsed = JsonPayloadZodSchema.parse(JSON.parse(joined))
        } catch {
          // keep raw string
        }
        await params.onEvent(parsed)
        receivedEvents += 1
        if (params.maxEvents && receivedEvents >= params.maxEvents) {
          controller.abort()
          break
        }
      }
      if (params.maxEvents && receivedEvents >= params.maxEvents) {
        break
      }
    }
  } catch (err) {
    if (!(err instanceof Error && err.name === 'AbortError')) {
      throw err
    }
  } finally {
    clearTimeout(timer)
    params.signal?.removeEventListener('abort', onParentAbort)
    await reader?.cancel().catch(() => {})
  }

  return { receivedEvents }
}

// ============================================================================
// Transport E — Protocol-Agnostic Professional Agent Delegation (Mastra / ACP v2 / MCP)
// ============================================================================

export type AgentDelegateProtocol = 'mastra-local' | 'acp-v2' | 'mcp-agent'

export type AgentSessionMode = 'ephemeral' | 'persistent'

export type AgentWorkspacePolicy = 'read-only' | 'isolated-write' | 'workspace-write'

export type AcpForegroundState = 'idle' | 'running' | 'requires_action' | 'unknown'

export interface AgentDelegationRequest {
  readonly agentId: string
  readonly protocol: AgentDelegateProtocol
  readonly sessionMode: AgentSessionMode
  readonly workspacePolicy: AgentWorkspacePolicy
  readonly correlation: CorrelationEnvelope
  readonly input: Record<string, unknown>
  readonly validationGates: readonly string[]
  readonly timeoutMs?: number
  readonly authCredential?: AuthCredential | string | undefined
  readonly principalId?: string | undefined
}

export interface AgentDelegationResult {
  /** Protocol/transport execution completed without crashing. */
  readonly completed: boolean
  /**
   * Independent deterministic validation outcome.
   * Enforces the invariant that ACP/Agent run completion does NOT equal task correctness.
   */
  readonly validationPassed: boolean
  /** Final gate result: requires BOTH execution completion AND validation pass. */
  readonly passed: boolean
  readonly agentId: string
  readonly protocol: AgentDelegateProtocol
  readonly sessionId?: string
  readonly foregroundState?: AcpForegroundState
  readonly output?: unknown
  readonly touchedFiles?: readonly string[]
  readonly validationDiagnostics?: readonly string[]
  readonly failureReason?: string
}

export interface AgentDelegationBridge {
  delegate(
    request: AgentDelegationRequest,
  ): Promise<Omit<AgentDelegationResult, 'passed'> & { readonly passed?: boolean }> | (Omit<AgentDelegationResult, 'passed'> & { readonly passed?: boolean })
}

/**
 * Executes a protocol-agnostic professional agent delegation (`mastra-local` | `acp-v2` | `mcp-agent`),
 * enforcing that `passed` is strictly `completed && validationPassed` (fail-closed if validation failed
 * or if ACP foreground state remained `requires_action` / `running`).
 */
export async function executeAgentDelegationTransport(params: {
  readonly request: AgentDelegationRequest
  readonly bridge: AgentDelegationBridge
}): Promise<AgentDelegationResult> {
  const raw = await params.bridge.delegate(params.request)
  const settledState =
    raw.foregroundState === undefined || raw.foregroundState === 'idle'
  const passed = Boolean(raw.completed && raw.validationPassed && settledState)
  const failureReason = passed
    ? undefined
    : raw.failureReason ??
      (!raw.completed
        ? `Agent '${params.request.agentId}' (${params.request.protocol}) did not complete.`
        : !settledState
          ? `Agent '${params.request.agentId}' ended in unsettled ACP foregroundState='${raw.foregroundState}'.`
          : `Agent '${params.request.agentId}' completed execution but failed validation gates [${params.request.validationGates.join(', ')}].`)

  return {
    completed: raw.completed,
    validationPassed: raw.validationPassed,
    passed,
    agentId: raw.agentId || params.request.agentId,
    protocol: raw.protocol || params.request.protocol,
    ...(raw.sessionId ? { sessionId: raw.sessionId } : {}),
    ...(raw.foregroundState ? { foregroundState: raw.foregroundState } : {}),
    ...(raw.output !== undefined ? { output: raw.output } : {}),
    ...(raw.touchedFiles ? { touchedFiles: raw.touchedFiles } : {}),
    ...(raw.validationDiagnostics ? { validationDiagnostics: raw.validationDiagnostics } : {}),
    ...(failureReason ? { failureReason } : {}),
  }
}
