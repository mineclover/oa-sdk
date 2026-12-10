#!/usr/bin/env node
/**
 * Live Multi-Server Operational Smoke Test Harness (`pnpm run ops:smoke [-- --live-llm]`).
 *
 * Exercises real TCP servers, real SQLite WAL + BLAKE3 CAS, real `oa-authoring` CLI,
 * real Rust `spec-vault` binary (axum HTTP + zstd pack/unpack + STDIO MCP),
 * real `spec-platform meta check --strict`, negative tamper/breaking/SSRF/auth fault injection,
 * and (with `--live-llm`) a live OpenAI `/v1/responses` + Langfuse Cloud Studio HITL round-trip.
 */

import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const execFileAsync = promisify(execFile)
import {
  createSpecVaultNodeServer,
  initSpecVault,
  LocalSpecVaultStore,
} from '../../../../packages/authoring-kit/src/vault/index.js'
import { loadEvalEnvironment, summarizeEvalEnvironment } from '../src/env-loader.js'
import { initLangfuseTelemetry } from '../src/langfuse-telemetry.js'
import { getPlatformCliPath } from '../src/recipe-studio.js'
import { startStudioHttpServer } from '../src/studio-server.js'
import { createSpecOpsStudioRuntime } from '../src/studio-workflows.js'

const EVALS_DIR = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(EVALS_DIR, '../../..')
const OA_AUTHORING_CLI = join(REPO_ROOT, 'packages/authoring-kit/dist/cli/index.js')
const RUST_SPEC_VAULT_BIN = join(REPO_ROOT, 'crates/spec-vault-rs/target/debug/spec-vault')
const AGENT_CATALOG_SRC = join(REPO_ROOT, 'examples/authoring-oa-sdk/agent-catalog')

interface OpsCheckResult {
  readonly id: string
  readonly category: string
  readonly ok: boolean
  readonly durationMs: number
  readonly detail: string
}

const results: OpsCheckResult[] = []

async function runCheck(
  id: string,
  category: string,
  fn: () => Promise<string> | string,
): Promise<void> {
  const t0 = Date.now()
  try {
    const detail = await fn()
    const durationMs = Date.now() - t0
    results.push({ id, category, ok: true, durationMs, detail })
    console.log(`[PASS] (${durationMs}ms) ${id}: ${detail}`)
  } catch (err) {
    const durationMs = Date.now() - t0
    const detail = err instanceof Error ? err.message : String(err)
    results.push({ id, category, ok: false, durationMs, detail })
    console.error(`[FAIL] (${durationMs}ms) ${id}: ${detail}`)
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const srv = createNetServer()
    srv.once('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)))
    })
  })
}

async function waitForHttpOk(
  url: string,
  timeoutMs = 8000,
  child?: ReturnType<typeof spawn>,
): Promise<Response> {
  const deadline = Date.now() + timeoutMs
  let lastErr = 'timeout'
  while (Date.now() < deadline) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(
        `Child process exited before ${url} became ready (code=${child.exitCode}, signal=${child.signalCode})`,
      )
    }
    try {
      const res = await fetch(url)
      if (res.ok) return res
      lastErr = `HTTP ${res.status}`
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err)
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Service not ready at ${url}: ${lastErr}`)
}

async function stopChildProcess(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolveExit) => {
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
    }, 3_000)
    child.once('exit', () => {
      clearTimeout(killTimer)
      resolveExit()
    })
    try {
      child.kill('SIGTERM')
    } catch {
      clearTimeout(killTimer)
      resolveExit()
    }
  })
}

async function main(): Promise<void> {
  const liveLlm = process.argv.includes('--live-llm')
  const tempRoot = mkdtempSync(join(tmpdir(), 'oa-ops-smoke-'))
  const vaultToken = `ops-smoke-token-${Date.now()}`

  try {
    // =========================================================================
    // OP-1: Live Dual-Server Boot (Studio + Authenticated Spec Vault TS)
    // =========================================================================
    const env = loadEvalEnvironment({ requireOpenAi: liveLlm })
    const telemetry = liveLlm && env.langfuse.enabled ? initLangfuseTelemetry(env) : undefined
    const studioRuntime = createSpecOpsStudioRuntime({
      ...(liveLlm ? { env } : {}),
      ...(telemetry ? { telemetry } : {}),
      defaultQualityMode: 'cost-first',
    })
    let studioSrv: Awaited<ReturnType<typeof startStudioHttpServer>> | undefined
    let remoteStore: LocalSpecVaultStore | undefined
    let vaultSrv: Awaited<ReturnType<typeof createSpecVaultNodeServer>> | undefined

    try {
      studioSrv = await startStudioHttpServer({
        port: 0,
        host: '127.0.0.1',
        runtime: studioRuntime,
      })

      const remoteVaultDir = join(tempRoot, 'remote-ts-vault')
      const remoteMgr = await initSpecVault({ workspaceDir: remoteVaultDir })
      await remoteMgr.close()
      remoteStore = new LocalSpecVaultStore(join(remoteVaultDir, '.spec-vault'))
      vaultSrv = await createSpecVaultNodeServer(remoteStore, {
        host: '127.0.0.1',
        port: 0,
        authToken: vaultToken,
      })
      const activeStudioSrv = studioSrv
      const activeVaultSrv = vaultSrv
      await runCheck('OP-1.1', 'dual-server', async () => {
        const [htmlRes, healthRes, wsRes, vaultHealthRes] = await Promise.all([
          fetch(`${activeStudioSrv.baseUrl}/`),
          fetch(`${activeStudioSrv.baseUrl}/api/studio/health`),
          fetch(`${activeStudioSrv.baseUrl}/api/studio/workspaces`),
          fetch(`${activeVaultSrv.url}/v1/vault/health`, {
            headers: { authorization: `Bearer ${vaultToken}` },
          }),
        ])
        assert(htmlRes.status === 200, `Studio HTML expected 200, got ${htmlRes.status}`)
        const html = await htmlRes.text()
        assert(html.includes('/api/studio/workspaces'), 'Studio HTML missing dynamic workspace loader')
        const health = (await healthRes.json()) as {
          status: string
          engine: string
          workspaces: string[]
        }
        assert(health.status === 'ok', 'Studio health not ok')
        const wsBody = (await wsRes.json()) as { workspaces: Array<{ id: string }> }
        const wsIds = wsBody.workspaces.map((w) => w.id)
        for (const expected of ['spec-ops', 'evidence-flow-graph', 'character-bible', 'agent-catalog']) {
          assert(wsIds.includes(expected), `Missing builtin workspace '${expected}'`)
        }
        const vh = (await vaultHealthRes.json()) as { ok: boolean; protocol: string }
        assert(vh.ok && vh.protocol === 'spec-vault-sync/v1', 'Vault health failed')
        return `Studio(${studioSrv.baseUrl}) + Vault(${vaultSrv.url}) alive; workspaces=[${wsIds.join(', ')}]`
      })

      await runCheck('OP-1.2', 'studio-catalog', async () => {
        const summaries: string[] = []
        for (const ws of ['spec-ops', 'evidence-flow-graph', 'character-bible', 'agent-catalog']) {
          const recRes = await fetch(`${studioSrv.baseUrl}/api/studio/recipes?workspace=${ws}`)
          assert(recRes.status === 200, `/recipes?workspace=${ws} failed (${recRes.status})`)
          const recJson = (await recRes.json()) as { entries: Array<{ id: string }> }
          assert(recJson.entries.length > 0, `Empty recipes for ${ws}`)
          summaries.push(`${ws}:${recJson.entries.length}`)
        }
        const graphRes = await fetch(`${studioSrv.baseUrl}/api/studio/graph?workspace=agent-catalog`)
        assert(graphRes.status === 200, `/graph?workspace=agent-catalog failed`)
        const graphJson = (await graphRes.json()) as {
          missingLinkAudit: { passed: boolean; brokenGraphEdges: unknown[] }
        }
        assert(graphJson.missingLinkAudit.passed, 'agent-catalog missingLinkAudit failed')

        const procRes = await fetch(
          `${studioSrv.baseUrl}/api/studio/procedures?workspace=agent-catalog`,
        )
        assert(procRes.status === 200, `/procedures?workspace=agent-catalog failed`)
        const procJson = (await procRes.json()) as { procedures: Array<{ blueprint: { id: string } }> }
        assert(
          procJson.procedures.some((p) => p.blueprint.id === 'architecture-review-delegation'),
          'agent-catalog procedure not discovered',
        )
        return `recipes=[${summaries.join(', ')}], agent-catalog graph=PASS, blueprint=discovered`
      })

      await runCheck('OP-1.3', 'studio-pins-and-guards', async () => {
        const pinsRes = await fetch(`${studioSrv.baseUrl}/api/studio/pins`)
        assert(pinsRes.status === 200, `/api/studio/pins HTTP ${pinsRes.status}`)
        const pins = (await pinsRes.json()) as {
          valid: boolean
          mdMetaRegistry: { checkedEntries: number }
          googleToolsPin: { verifiedFiles: number; shortCommit: string }
        }
        assert(pins.valid, 'Upstream pins verification failed')

        // Negative SSRF guard -> HTTP 400
        const ssrfRes = await fetch(
          `${studioSrv.baseUrl}/api/studio/meeting-events/proxy?dashboardUrl=http://example.com`,
        )
        assert(ssrfRes.status === 400, `SSRF guard expected 400, got ${ssrfRes.status}`)

        // Negative unknown workspace -> HTTP 400
        const unknownWsRes = await fetch(
          `${studioSrv.baseUrl}/api/studio/recipes?workspace=ghost-domain`,
        )
        assert(unknownWsRes.status === 400, `Unknown workspace expected 400, got ${unknownWsRes.status}`)

        // Negative Vault unauthenticated access -> HTTP 401
        const unauthVaultRes = await fetch(`${vaultSrv.url}/v1/vault/refs`)
        assert(unauthVaultRes.status === 401, `Unauth vault expected 401, got ${unauthVaultRes.status}`)

        return `pins=valid(novel:${pins.mdMetaRegistry.checkedEntries}, google-tools:${pins.googleToolsPin.verifiedFiles}@${pins.googleToolsPin.shortCommit}), ssrf=400, unknownWs=400, vaultAuth=401`
      })

      // =======================================================================
      // OP-2: Spec Vault + Scanner + Tamper Detection + Breaking .tsp Gate
      // =======================================================================
      const wsClone = join(tempRoot, 'agent-catalog-clone')
      cpSync(AGENT_CATALOG_SRC, wsClone, {
        recursive: true,
        filter: (src) => !basename(src).startsWith('.env') && basename(src) !== '.spec-vault',
      })

      await runCheck('OP-2.1', 'scanner-tamper-detect', () => {
        const manifestPath = join(tempRoot, 'baseline.scan.json')
        const cachePath = join(tempRoot, 'scan.cache.json')
        execFileSync(
          process.execPath,
          [OA_AUTHORING_CLI, 'scan', '--dir', wsClone, '--out', manifestPath, '--cache', cachePath, '--json'],
          { encoding: 'utf8' },
        )
        const okVerify = spawnSync(
          process.execPath,
          [OA_AUTHORING_CLI, 'scan', 'verify', '--dir', wsClone, '--baseline', manifestPath, '--json'],
          { encoding: 'utf8' },
        )
        assert(okVerify.status === 0, `Clean scan verify failed: ${okVerify.stderr}`)

        // 1-byte tamper in Markdown section -> must fail closed (exit 1)
        const targetMd = join(wsClone, 'docs/agents/architecture-reviewer.md')
        const origMd = readFileSync(targetMd, 'utf8')
        writeFileSync(targetMd, origMd.replace('read-only', 'read-onlx'), 'utf8')
        const tamperVerify = spawnSync(
          process.execPath,
          [OA_AUTHORING_CLI, 'scan', 'verify', '--dir', wsClone, '--baseline', manifestPath, '--json'],
          { encoding: 'utf8' },
        )
        writeFileSync(targetMd, origMd, 'utf8')
        assert(tamperVerify.status === 1, `Tamper verify expected exit 1, got ${tamperVerify.status}`)
        const parsed = JSON.parse(tamperVerify.stdout) as { issues: Array<{ code: string }> }
        const codes = parsed.issues.map((i) => i.code)
        assert(
          codes.includes('DIGEST_MISMATCH') || codes.includes('SECTION_HASH_MISMATCH'),
          `Expected tamper code, got [${codes.join(', ')}]`,
        )
        return `clean=OK, 1-byte tamper blocked(exit=1, codes=[${codes.join(', ')}])`
      })

      await runCheck('OP-2.2', 'vault-sync-and-breaking-gate', async () => {
        const cliEnv = { ...process.env, VAULT_TOKEN: vaultToken }
        await execFileAsync(
          process.execPath,
          [OA_AUTHORING_CLI, 'vault', 'init', '--workspace', wsClone, '--json'],
          { env: cliEnv, encoding: 'utf8' },
        )
        await execFileAsync(
          process.execPath,
          [
            OA_AUTHORING_CLI,
            'vault',
            'remote',
            'add',
            '--workspace',
            wsClone,
            '--name',
            'origin',
            '--kind',
            'http',
            '--endpoint',
            vaultSrv.url,
            '--sync-mode',
            'push-on-commit',
            '--auth-env',
            'VAULT_TOKEN',
            '--json',
          ],
          { env: cliEnv, encoding: 'utf8' },
        )
        const { stdout: commit1Raw } = await execFileAsync(
          process.execPath,
          [
            OA_AUTHORING_CLI,
            'vault',
            'commit',
            '--workspace',
            wsClone,
            '--message',
            'Baseline agent-catalog SSOT',
            '--entry',
            join(wsClone, 'tsp/agent-catalog.tsp'),
            '--json',
          ],
          { env: cliEnv, encoding: 'utf8' },
        )
        const commit1 = JSON.parse(commit1Raw) as {
          commitId: string
          remoteOutcomes: Array<{ status: string; uploadedBlobs?: number }>
        }
        assert(
          commit1.remoteOutcomes[0]?.status === 'synced',
          `push-on-commit expected status='synced', got ${JSON.stringify(commit1.remoteOutcomes)}`,
        )

        const { stdout: impactRaw } = await execFileAsync(
          process.execPath,
          [
            OA_AUTHORING_CLI,
            'vault',
            'graph',
            '--workspace',
            wsClone,
            '--impact',
            'model:AgentProfile',
            '--json',
          ],
          { env: cliEnv, encoding: 'utf8' },
        )
        const impactJson = JSON.parse(impactRaw) as {
          projection: { nodes: unknown[]; edges: unknown[] }
          impact: { impactedNodes: unknown[] }
        }
        assert(impactJson.projection.nodes.length > 0, 'Vault graph empty')

        // Inject Breaking .tsp schema change (remove required field `workspacePolicy`) -> must fail closed
        const tspPath = join(wsClone, 'tsp/agent-catalog.tsp')
        const origTsp = readFileSync(tspPath, 'utf8')
        const brokenTsp = origTsp.replace(
          'workspacePolicy: AgentWorkspacePolicy;',
          '// removed breaking field',
        )
        writeFileSync(tspPath, brokenTsp, 'utf8')
        const breakingRes = spawnSync(
          process.execPath,
          [
            OA_AUTHORING_CLI,
            'vault',
            'commit',
            '--workspace',
            wsClone,
            '--message',
            'Should fail breaking gate',
            '--entry',
            tspPath,
            '--reject-breaking',
            '--json',
          ],
          { env: cliEnv, encoding: 'utf8' },
        )
        writeFileSync(tspPath, origTsp, 'utf8')
        assert(breakingRes.status !== 0, 'Breaking .tsp commit should have been rejected')

        const { stdout: verifyRaw } = await execFileAsync(
          process.execPath,
          [OA_AUTHORING_CLI, 'vault', 'verify', '--workspace', wsClone, '--json'],
          { env: cliEnv, encoding: 'utf8' },
        )
        const verified = JSON.parse(verifyRaw) as { ok: boolean; checkedBlobs: number }
        assert(verified.ok, 'Vault verify failed')
        return `commit=${commit1.commitId.slice(0, 14)}.. synced(blobs=${commit1.remoteOutcomes[0]?.uploadedBlobs ?? 0}), graphNodes=${impactJson.projection.nodes.length}, breakingGate=BLOCKED, verify=OK(blobs=${verified.checkedBlobs})`
      })

      // =======================================================================
      // OP-3: Live Rust Data-Plane (axum HTTP + zstd pack/unpack + STDIO MCP)
      // =======================================================================
      await runCheck('OP-3.1', 'rust-data-plane', async () => {
        assert(existsSync(RUST_SPEC_VAULT_BIN), `Rust binary missing: ${RUST_SPEC_VAULT_BIN}`)
        const rustRemoteDir = join(tempRoot, 'rust-remote')
        execFileSync(RUST_SPEC_VAULT_BIN, ['init', '--workspace', rustRemoteDir, '--json'], {
          encoding: 'utf8',
        })
        const rustPort = await allocateFreePort()
        const rustChild = spawn(
          RUST_SPEC_VAULT_BIN,
          [
            'serve',
            '--vault-dir',
            join(rustRemoteDir, '.spec-vault'),
            '--host',
            '127.0.0.1',
            '--port',
            String(rustPort),
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        )
        rustChild.stdout?.resume()
        rustChild.stderr?.resume()
        try {
          const rustUrl = `http://127.0.0.1:${rustPort}`
          await waitForHttpOk(`${rustUrl}/v1/vault/health`, 8000, rustChild)

          // Push TS workspace -> Rust axum HTTP server
          execFileSync(
            process.execPath,
            [
              OA_AUTHORING_CLI,
              'vault',
              'remote',
              'add',
              '--workspace',
              wsClone,
              '--name',
              'rust-origin',
              '--kind',
              'http',
              '--endpoint',
              rustUrl,
              '--sync-mode',
              'manual',
              '--json',
            ],
            { encoding: 'utf8' },
          )
          const { stdout: pushRaw } = await execFileAsync(
            process.execPath,
            [
              OA_AUTHORING_CLI,
              'vault',
              'push',
              '--workspace',
              wsClone,
              '--remote',
              'rust-origin',
              '--json',
            ],
            { encoding: 'utf8' },
          )
          const pushJson = JSON.parse(pushRaw) as { ok: boolean; outcome: { status: string } }
          assert(
            pushJson.ok && pushJson.outcome.status === 'synced',
            `TS -> Rust push failed: ${JSON.stringify(pushJson)}`,
          )

          // Diverged second workspace push must trigger CAS 409 conflict fail-closed
          const wsDiverged = join(tempRoot, 'ws-diverged')
          cpSync(AGENT_CATALOG_SRC, wsDiverged, {
            recursive: true,
            filter: (src) => !basename(src).startsWith('.env') && basename(src) !== '.spec-vault',
          })
          writeFileSync(join(wsDiverged, 'docs/diverged.md'), '# Diverged Branch\n', 'utf8')
          await execFileAsync(
            process.execPath,
            [OA_AUTHORING_CLI, 'vault', 'init', '--workspace', wsDiverged, '--json'],
            { encoding: 'utf8' },
          )
          await execFileAsync(
            process.execPath,
            [
              OA_AUTHORING_CLI,
              'vault',
              'remote',
              'add',
              '--workspace',
              wsDiverged,
              '--name',
              'rust-origin',
              '--kind',
              'http',
              '--endpoint',
              rustUrl,
              '--sync-mode',
              'manual',
              '--json',
            ],
            { encoding: 'utf8' },
          )
          await execFileAsync(
            process.execPath,
            [OA_AUTHORING_CLI, 'vault', 'commit', '--workspace', wsDiverged, '--message', 'Diverged', '--json'],
            { encoding: 'utf8' },
          )
          const conflictRes = spawnSync(
            process.execPath,
            [OA_AUTHORING_CLI, 'vault', 'push', '--workspace', wsDiverged, '--remote', 'rust-origin', '--json'],
            { encoding: 'utf8' },
          )
          assert(conflictRes.status === 1, `Expected CAS conflict exit 1, got ${conflictRes.status}`)
          const conflictJson = JSON.parse(conflictRes.stdout) as { outcome: { status: string } }
          assert(
            conflictJson.outcome.status === 'conflict',
            `Expected conflict status, got ${conflictJson.outcome.status}`,
          )

          // Rust zstd pack -> unpack -> verify
          const packFile = join(tempRoot, 'backup.svpack.zst')
          const restoreDir = join(tempRoot, 'rust-restored')
          execFileSync(
            RUST_SPEC_VAULT_BIN,
            ['pack', '--workspace', rustRemoteDir, '--out', packFile, '--json'],
            { encoding: 'utf8' },
          )
          execFileSync(
            RUST_SPEC_VAULT_BIN,
            ['init', '--workspace', restoreDir, '--json'],
            { encoding: 'utf8' },
          )
          execFileSync(
            RUST_SPEC_VAULT_BIN,
            ['unpack', '--workspace', restoreDir, '--input', packFile, '--json'],
            { encoding: 'utf8' },
          )
          const rustVerifyRaw = execFileSync(
            RUST_SPEC_VAULT_BIN,
            ['verify', '--workspace', restoreDir, '--json'],
            { encoding: 'utf8' },
          )
          const rustVerify = JSON.parse(rustVerifyRaw) as { ok: boolean }
          assert(rustVerify.ok, 'Rust unpack verify failed')

          // Rust STDIO MCP JSON-RPC `vault_scan`
          const mcpInput = [
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ops-smoke', version: '1.0.0' } },
            }),
            JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: { name: 'vault_scan', arguments: {} },
            }),
          ].join('\n') + '\n'
          const mcpRes = spawnSync(RUST_SPEC_VAULT_BIN, ['mcp', '--workspace', wsClone], {
            input: mcpInput,
            encoding: 'utf8',
            timeout: 10_000,
          })
          assert(mcpRes.status === 0, `Rust MCP exited ${mcpRes.status}: ${mcpRes.stderr}`)
          assert(mcpRes.stdout.includes('workspace-scan/v1'), 'Rust MCP vault_scan missing manifest')

          return `TS->Rust axum(${rustUrl}) synced, CAS-409 conflict blocked, zstd pack/unpack verified, STDIO MCP vault_scan=OK`
        } finally {
          await stopChildProcess(rustChild)
        }
      })

      // =======================================================================
      // OP-4: Negative md-meta-core Gate (Dangling section-ref + Axis A shadow)
      // =======================================================================
      await runCheck('OP-4.1', 'md-meta-negative-gates', () => {
        const negDir = join(tempRoot, 'agent-catalog-neg')
        cpSync(AGENT_CATALOG_SRC, negDir, {
          recursive: true,
          filter: (src) => !basename(src).startsWith('.env') && basename(src) !== '.spec-vault',
        })
        const agentMd = join(negDir, 'docs/agents/architecture-reviewer.md')
        const orig = readFileSync(agentMd, 'utf8')
        const mutated = orig
          .replace('- SKILL-DEPENDENCY-ANALYSIS', '- SKILL-GHOST-MISSING')
          .replace('workspacePolicy: read-only', 'workspacePolicy: read-only\ninstructionsProse: illegal-axis-a-shadow')
        writeFileSync(agentMd, mutated, 'utf8')

        const checkRes = spawnSync(
          process.execPath,
          [
            getPlatformCliPath(),
            'meta',
            'check',
            '--root',
            join(negDir, 'docs'),
            '--domain-profile',
            join(negDir, 'config/profile.json'),
            '--strict',
            '--json',
          ],
          { encoding: 'utf8' },
        )
        const report = JSON.parse(checkRes.stdout) as {
          valid: boolean
          issues: Array<{ code: string }>
        }
        assert(!report.valid, 'Negative meta check unexpectedly passed')
        const codes = new Set(report.issues.map((i) => i.code))
        assert(codes.has('DANGLING_SECTION_REF'), `Missing DANGLING_SECTION_REF in [${[...codes].join(', ')}]`)
        assert(
          codes.has('HEADING_TARGET_SHADOWS_YAML'),
          `Missing HEADING_TARGET_SHADOWS_YAML in [${[...codes].join(', ')}]`,
        )
        return `negative meta check fail-closed OK: detected [${[...codes].join(', ')}]`
      })

      // =======================================================================
      // OP-5 (Optional --live-llm): Real OpenAI /v1/responses + Langfuse Cloud
      // =======================================================================
      if (liveLlm) {
        await runCheck('OP-5.1', 'live-openai-langfuse-studio', async () => {
          const safeEnv = summarizeEvalEnvironment(env)
          const streamRes = await fetch(`${activeStudioSrv.baseUrl}/api/studio/author/stream`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              workspace: 'spec-ops',
              caseId: 'case-01-api-spec-add',
              qualityMode: 'cost-first',
              maxRetries: 1,
            }),
          })
          assert(streamRes.status === 200, `Live Studio stream HTTP ${streamRes.status}`)
          const sseText = await streamRes.text()
          const chunks = sseText
            .split('\n')
            .filter((l) => l.startsWith('data: '))
            .map((l) => l.slice(6).trim())
            .filter((raw) => raw && raw !== '[DONE]')
            .map((raw) => JSON.parse(raw) as { type: string; data?: Record<string, unknown> })

          const suspendChunk = chunks.find((c) => c.type === 'data-suspend')
          assert(suspendChunk?.data?.runId, `Live run did not reach HITL suspend: ${sseText.slice(0, 400)}`)
          const runId = String(suspendChunk.data.runId)
          const payload = suspendChunk.data.suspendPayload as {
            passedAllGates?: boolean
            finalModel?: string
            langfuseTraceId?: string
          }
          assert(payload?.passedAllGates === true, 'Live GPT-6 run did not pass 4-gates')

          const resumeRes = await fetch(`${activeStudioSrv.baseUrl}/api/studio/runs/${runId}/resume`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              approved: true,
              commitToTarget: false,
              reviewerNote: 'Live ops-smoke verified (no target disk mutation)',
            }),
          })
          const resumed = (await resumeRes.json()) as { status: string }
          assert(resumed.status === 'completed', `Resume expected completed, got ${resumed.status}`)

          let lfSummary = 'langfuse=off'
          if (telemetry?.enabled && payload.langfuseTraceId) {
            await telemetry.flushAndShutdown()
            const verify = await telemetry.verifyCloudIngestion({
              fromStartTime: new Date(Date.now() - 120_000).toISOString(),
              expectedTraceIds: [payload.langfuseTraceId],
            })
            lfSummary = `langfuse=${verify.verified ? 'VERIFIED' : 'PENDING'}(trace=${payload.langfuseTraceId.slice(0, 8)}.., scores=${verify.scoreCount})`
          }
          return `model=${payload.finalModel ?? 'unknown'}, 4-gates=PASS, HITL=completed, ${lfSummary}, env=${safeEnv.openaiBaseUrl}`
        })
      }
    } finally {
      await studioSrv?.close()
      await vaultSrv?.close()
      remoteStore?.close()
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }

  const failed = results.filter((r) => !r.ok)
  console.log(
    `\n=== OPS SMOKE SUMMARY: ${results.length - failed.length}/${results.length} PASSED ===`,
  )
  if (failed.length > 0) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err))
  process.exitCode = 1
})
