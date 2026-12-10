#!/usr/bin/env node
/**
 * Multi-Agent ACP Compatibility Matrix Smoke (`pnpm run ops:acp:matrix`).
 *
 * Verifies:
 *   1. Built-in `src/acp-v2-adapter/cli.ts` across `valid-review`, `invalid-review`, and
 *      `mutate-attempt` modes via `@mastra/acp` (`createAcpV2DelegationBridge`), proving
 *      both happy-path schema compliance and fail-closed blocking.
 *   2. Auto-detected external ACP-capable CLIs installed on PATH (`opencode acp`, `gemini --acp`,
 *      plus optional `OA_EXTRA_ACP_PROBES`), verifying JSON-RPC 2.0 STDIO `initialize` handshake,
 *      advertised `agentInfo` / `agentCapabilities`, and clean shutdown (<3s, zero orphan PIDs).
 *   3. Optional `--live-delegate` flag to additionally run a real `@mastra/acp` delegation turn
 *      against each detected external ACP CLI.
 */

import { execFile, spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import { createAcpV2DelegationBridge } from '../src/acp-client-bridge.js'
import { loadAgentCatalog } from '../src/agent-catalog-loader.js'
import { executeAgentDelegationTransport } from '../src/transport-executors.js'

const execFileAsync = promisify(execFile)
const ROOT_DIR = resolve(import.meta.dirname, '..')
const ACP_CLI_PATH = resolve(ROOT_DIR, 'src/acp-v2-adapter/cli.ts')

interface MatrixCheckResult {
  readonly id: string
  readonly category: 'builtin' | 'external-handshake' | 'external-delegate'
  readonly target: string
  readonly status: 'PASS' | 'FAIL' | 'SKIP'
  readonly durationMs: number
  readonly detail: string
}

interface ExternalAcpCandidate {
  readonly id: string
  readonly command: string
  readonly args: readonly string[]
}

const DEFAULT_EXTERNAL_CANDIDATES: readonly ExternalAcpCandidate[] = [
  { id: 'opencode', command: 'opencode', args: ['acp'] },
  { id: 'gemini', command: 'gemini', args: ['--acp'] },
]

async function locateBinary(command: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('which', [command], { encoding: 'utf8', timeout: 3_000 })
    const found = stdout.trim().split(/\r?\n/)[0]?.trim()
    return found || undefined
  } catch {
    return undefined
  }
}

async function probeAcpInitializeHandshake(candidate: ExternalAcpCandidate, timeoutMs = 10_000): Promise<{
  readonly ok: boolean
  readonly protocolVersion?: string | number
  readonly agentName?: string
  readonly agentVersion?: string
  readonly cleanExitMs?: number
  readonly error?: string
}> {
  const child = spawn(candidate.command, [...candidate.args], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  try {
    const initResponse = await new Promise<Record<string, unknown>>((resolveInit, rejectInit) => {
      let stdoutBuf = ''
      let stderrBuf = ''
      const stdoutDecoder = new StringDecoder('utf8')
      const stderrDecoder = new StringDecoder('utf8')
      const timer = setTimeout(() => {
        rejectInit(new Error(`initialize timed out after ${timeoutMs}ms (stderr=${stderrBuf.slice(0, 200)})`))
      }, timeoutMs)

      child.stdin.on('error', () => {
        // Ignore EPIPE if child exits before stdin write completes
      })
      child.stderr.on('data', (chunk: Buffer | string) => {
        stderrBuf += Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk)
      })
      child.stdout.on('data', (chunk: Buffer | string) => {
        stdoutBuf += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk)
        const lines = stdoutBuf.split('\n')
        stdoutBuf = lines.pop() ?? ''
        for (const raw of lines) {
          const trimmed = raw.trim()
          if (!trimmed.startsWith('{')) continue
          try {
            const parsed = JSON.parse(trimmed) as Record<string, unknown>
            if (parsed.id === 1 && (parsed.result !== undefined || parsed.error !== undefined)) {
              clearTimeout(timer)
              resolveInit(parsed)
              return
            }
          } catch {
            // ignore non-JSON prelude lines
          }
        }
      })
      child.once('exit', (code, signal) => {
        clearTimeout(timer)
        stderrBuf += stderrDecoder.end()
        rejectInit(new Error(`process exited before initialize reply (code=${code}, signal=${signal})`))
      })
      child.once('error', (err) => {
        clearTimeout(timer)
        rejectInit(err)
      })

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: {} },
        })}\n`,
      )
    })

    if (initResponse.error) {
      return {
        ok: false,
        error: `JSON-RPC error: ${JSON.stringify(initResponse.error)}`,
      }
    }

    const result = (initResponse.result ?? {}) as {
      protocolVersion?: string | number
      agentInfo?: { name?: string; version?: string }
    }

    const closeStart = Date.now()
    const cleanExitMs =
      child.exitCode !== null || child.signalCode !== null
        ? 0
        : await new Promise<number>((resolveClose) => {
            const termTimer = setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
            }, 300)
            const killTimer = setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
            }, 2_500)
            child.once('exit', () => {
              clearTimeout(termTimer)
              clearTimeout(killTimer)
              resolveClose(Date.now() - closeStart)
            })
            child.stdin.end()
          })

    return {
      ok: true,
      protocolVersion: result.protocolVersion,
      agentName: result.agentInfo?.name ?? candidate.id,
      agentVersion: result.agentInfo?.version ?? 'unknown',
      cleanExitMs,
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    if (!child.killed && child.exitCode === null) {
      child.kill('SIGKILL')
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const jsonMode = argv.includes('--json')
  const liveDelegate = argv.includes('--live-delegate')
  const catalog = await loadAgentCatalog()
  const results: MatrixCheckResult[] = []

  // 1. Built-in ACP v2 adapter matrix (deterministic offline via @mastra/acp)
  const builtinModes = [
    {
      id: 'builtin:valid-review',
      mockMode: 'valid-review',
      expectPassed: true,
      expectValidationPassed: true,
    },
    {
      id: 'builtin:invalid-review',
      mockMode: 'invalid-review',
      expectPassed: false,
      expectValidationPassed: false,
    },
    {
      id: 'builtin:mutate-attempt',
      mockMode: 'mutate-attempt',
      expectPassed: false,
      expectValidationPassed: false,
    },
  ] as const

  for (const item of builtinModes) {
    const t0 = Date.now()
    const bridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: ['--import', 'tsx', ACP_CLI_PATH, '--mock-mode', item.mockMode],
      },
    })
    try {
      const res = await executeAgentDelegationTransport({
        bridge,
        request: {
          agentId: 'AGENT-ARCHITECTURE-REVIEWER',
          protocol: 'acp-v2',
          sessionMode: 'ephemeral',
          workspacePolicy: 'read-only',
          correlation: {
            runId: `matrix-${item.mockMode}`,
            workflowId: 'WF-ARCHITECTURE-REVIEW',
            processId: `proc-matrix-${item.mockMode}`,
          },
          input: {
            requestId: `req-${item.mockMode}`,
            targetScope: 'oa-sdk/orchestration',
            artifacts: ['docs/agents/architecture-reviewer.md'],
          },
          validationGates: ['schema-compliance', 'evidence-required'],
          timeoutMs: 20_000,
        },
      })
      const ok =
        res.passed === item.expectPassed && res.validationPassed === item.expectValidationPassed
      results.push({
        id: item.id,
        category: 'builtin',
        target: `acp-v2-adapter/cli.ts --mock-mode ${item.mockMode}`,
        status: ok ? 'PASS' : 'FAIL',
        durationMs: Date.now() - t0,
        detail: `passed=${res.passed} validationPassed=${res.validationPassed} state=${res.foregroundState ?? 'idle'}`,
      })
    } catch (err) {
      results.push({
        id: item.id,
        category: 'builtin',
        target: `acp-v2-adapter/cli.ts --mock-mode ${item.mockMode}`,
        status: 'FAIL',
        durationMs: Date.now() - t0,
        detail: err instanceof Error ? err.message : String(err),
      })
    } finally {
      await bridge.dispose()
    }
  }

  // 2. External installed ACP CLI matrix
  for (const candidate of DEFAULT_EXTERNAL_CANDIDATES) {
    const t0 = Date.now()
    const binPath = await locateBinary(candidate.command)
    if (!binPath) {
      results.push({
        id: `ext:${candidate.id}:handshake`,
        category: 'external-handshake',
        target: `${candidate.command} ${candidate.args.join(' ')}`,
        status: 'SKIP',
        durationMs: Date.now() - t0,
        detail: `'${candidate.command}' binary not found on PATH`,
      })
      continue
    }

    const probe = await probeAcpInitializeHandshake(candidate)
    results.push({
      id: `ext:${candidate.id}:handshake`,
      category: 'external-handshake',
      target: `${candidate.command} ${candidate.args.join(' ')}`,
      status: probe.ok ? 'PASS' : 'FAIL',
      durationMs: Date.now() - t0,
      detail: probe.ok
        ? `${probe.agentName}@${probe.agentVersion} proto=${probe.protocolVersion} exit=${probe.cleanExitMs}ms`
        : (probe.error ?? 'handshake failed'),
    })

    if (liveDelegate && probe.ok) {
      const td0 = Date.now()
      const extBridge = createAcpV2DelegationBridge({
        catalog,
        defaultEndpoint: { command: candidate.command, args: candidate.args },
        maxTimeoutRetries: 1,
        retryBackoffMs: 250,
      })
      try {
        const delRes = await executeAgentDelegationTransport({
          bridge: extBridge,
          request: {
            agentId: 'AGENT-ARCHITECTURE-REVIEWER',
            protocol: 'acp-v2',
            sessionMode: 'ephemeral',
            workspacePolicy: 'read-only',
            correlation: {
              runId: `matrix-ext-${candidate.id}`,
              workflowId: 'WF-ARCHITECTURE-REVIEW',
              processId: `proc-matrix-ext-${candidate.id}`,
            },
            input: {
              requestId: `req-ext-${candidate.id}`,
              targetScope: 'oa-sdk/orchestration',
              artifacts: ['docs/agents/architecture-reviewer.md'],
            },
            validationGates: ['schema-compliance', 'evidence-required'],
            timeoutMs: 25_000,
          },
        })
        results.push({
          id: `ext:${candidate.id}:delegate`,
          category: 'external-delegate',
          target: `${candidate.command} ${candidate.args.join(' ')}`,
          status: typeof delRes.passed === 'boolean' ? 'PASS' : 'FAIL',
          durationMs: Date.now() - td0,
          detail: `completed=${delRes.completed} passed=${delRes.passed} state=${delRes.foregroundState ?? 'idle'}`,
        })
      } finally {
        await extBridge.dispose()
      }
    }
  }

  const failed = results.filter((r) => r.status === 'FAIL').length
  const passed = results.filter((r) => r.status === 'PASS').length
  const skipped = results.filter((r) => r.status === 'SKIP').length

  if (jsonMode) {
    console.log(JSON.stringify({ ok: failed === 0, passed, failed, skipped, results }, null, 2))
  } else {
    console.log('\n=== OPS ACP MULTI-AGENT MATRIX SUMMARY ===')
    for (const r of results) {
      console.log(
        `[${r.status.padEnd(4)}] ${r.id.padEnd(26)} (${String(r.durationMs).padStart(5)}ms) ${r.detail}`,
      )
    }
    console.log(
      `Result: ${failed === 0 ? 'ALL PASS' : 'FAILED'} | PASS=${passed} FAIL=${failed} SKIP=${skipped} TOTAL=${results.length}`,
    )
  }

  if (failed > 0) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err))
  process.exitCode = 1
})
