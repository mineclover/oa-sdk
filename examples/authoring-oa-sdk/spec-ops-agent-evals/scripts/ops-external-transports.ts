#!/usr/bin/env node
/**
 * T-03 Live External Engine 4-Transport E2E Verification (`pnpm run ops:transports`).
 *
 * 1. Auto-probes local external engine bundles (`NOVEL_ENGINE_ROOT`, `GOOGLE_TOOLS_ROOT`,
 *    `MD_META_CORE_ENTRY`). Missing bundles record an explicit `SKIP` reason; available
 *    bundles are executed live.
 * 2. Executes all 3 reference blueprints in `blueprints/` via live `ProcedureDagRuntime`
 *    under isolated `artifacts/runs/<runId>/` directories:
 *      - `meeting-hitl-ledger.procedure.json` (Transport B `meeting-cli` + Transport D HITL `sync`/`verify` + Transport C STDIO `meeting-mcp`)
 *      - `video-projection-workbench.procedure.json` (Transport C STDIO `writing-mcp` + Transport B `md-workbench models --audit` pinnedMode)
 *      - `novel-episode-handoff.procedure.json` (Transport A L2 PM `CONF-ART` dispatch/eval READY+HELD + Transport B `novel-cli catalog-list --json`)
 * 3. Launches live `meeting-cli dashboard --port 0 --no-openai --sample-27` and verifies
 *    loopback SSE relay through Studio `GET /api/studio/meeting-events/proxy` (ephemeral `port: 0`)
 *    plus SSRF non-loopback HTTP 400 guard.
 * 4. Verifies BLAKE3 `transferSeals` and RapidHash V3 `sectionHashesByFile` outputs and
 *    Zero Root Pollution (`git status --porcelain` delta = 0 on `novel-engine-ts` & `google-tools`).
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_GOOGLE_TOOLS_PIN_PATH,
  DEFAULT_NOVEL_ENGINE_MD_META_DIR,
  verifyGoogleToolsVendorPin,
  verifyMdMetaRegistryPins,
} from '../src/contract-pin-verifier.js'
import { loadProcedureBlueprint, validateProcedureBlueprint } from '../src/procedure-blueprint.js'
import { createProcedureDagRuntime } from '../src/procedure-dag-compiler.js'
import { startStudioHttpServer } from '../src/studio-server.js'
import { createSpecOpsStudioRuntime } from '../src/studio-workflows.js'
import {
  assertSafeArtifactIsolationPath,
  DEFAULT_GOOGLE_TOOLS_ROOT,
  DEFAULT_MD_META_CORE_ENTRY,
  DEFAULT_NOVEL_ENGINE_ROOT,
  resolveCliBinaryBundlePath,
  resolveMcpServerBundlePath,
  type PmDomainEngineBridge,
} from '../src/transport-executors.js'

const execFileAsync = promisify(execFile)

const EVALS_DIR = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(EVALS_DIR, '../../..')
const BLUEPRINTS_DIR = join(EVALS_DIR, 'blueprints')

const B3_RE = /^b3:[0-9a-f]{64}$/
const RH3_RE = /^rh3:[0-9a-f]{16}$/

type ScenarioStatus = 'PASS' | 'SKIP' | 'FAIL'

interface TransportScenarioResult {
  readonly id: string
  readonly status: ScenarioStatus
  readonly durationMs: number
  readonly detail: string
}

const results: TransportScenarioResult[] = []

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

async function runScenario(
  id: string,
  requiredBundles: readonly { readonly label: string; readonly path: string }[],
  fn: () => Promise<string>,
): Promise<void> {
  const missing = requiredBundles.filter((b) => !existsSync(b.path))
  if (missing.length > 0) {
    const reason = `Missing external engine bundle(s): ${missing.map((m) => `${m.label}(${m.path})`).join(', ')}`
    results.push({ id, status: 'SKIP', durationMs: 0, detail: reason })
    console.log(`[SKIP] ${id}: ${reason}`)
    return
  }

  const t0 = Date.now()
  try {
    const detail = await fn()
    const durationMs = Date.now() - t0
    results.push({ id, status: 'PASS', durationMs, detail })
    console.log(`[PASS] (${durationMs}ms) ${id}: ${detail}`)
  } catch (err) {
    const durationMs = Date.now() - t0
    const detail = err instanceof Error ? err.message : String(err)
    results.push({ id, status: 'FAIL', durationMs, detail })
    console.error(`[FAIL] (${durationMs}ms) ${id}: ${detail}`)
  }
}

async function captureGitPorcelain(repoDir: string): Promise<string | null> {
  if (!existsSync(repoDir) || !existsSync(join(repoDir, '.git'))) {
    return null
  }
  const { stdout } = await execFileAsync('git', ['-C', repoDir, 'status', '--porcelain'], {
    encoding: 'utf8',
  })
  return stdout
}

interface SpawnedDashboard {
  readonly url: string
  readonly port: number
  readonly child: ChildProcess
  readonly stop: () => Promise<void>
}

async function startMeetingDashboard(params: {
  readonly meetingCliBundle: string
  readonly ledgerDir: string
}): Promise<SpawnedDashboard> {
  const child = spawn(
    process.execPath,
    [
      params.meetingCliBundle,
      'dashboard',
      '--port',
      '0',
      '--ledger',
      params.ledgerDir,
      '--sample-27',
      '--no-openai',
    ],
    {
      cwd: params.ledgerDir,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  const bound = await new Promise<{ url: string; port: number }>((resolveBound, rejectBound) => {
    let stdoutBuf = ''
    let stderrBuf = ''
    let settled = false

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        rejectBound(
          new Error(
            `meeting-cli dashboard startup timeout (stdout=${stdoutBuf.slice(0, 300)}, stderr=${stderrBuf.slice(0, 300)})`,
          ),
        )
      }
    }, 15_000)

    const finish = (err?: Error, val?: { url: string; port: number }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) rejectBound(err)
      else resolveBound(val!)
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      const firstBrace = stdoutBuf.indexOf('{')
      const lastBrace = stdoutBuf.lastIndexOf('}')
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        try {
          const parsed = JSON.parse(stdoutBuf.slice(firstBrace, lastBrace + 1)) as {
            ok?: boolean
            url?: string
            port?: number
          }
          if (parsed.ok && typeof parsed.url === 'string' && typeof parsed.port === 'number') {
            finish(undefined, { url: parsed.url, port: parsed.port })
          }
        } catch {
          // keep buffering until closing brace of JSON object arrives
        }
      }
    })

    child.stderr.on('data', (chunk) => {
      stderrBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    })

    child.once('error', (err) => finish(err))
    child.once('exit', (code) =>
      finish(
        new Error(
          `meeting-cli dashboard exited early (code=${code ?? 'null'}, stderr=${stderrBuf.slice(0, 300)})`,
        ),
      ),
    )
  })

  let exited = false
  child.once('exit', () => {
    exited = true
  })

  const stop = async () => {
    if (exited || child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolveExit) => {
      const killTimer = setTimeout(() => {
        if (!exited && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
        }
        resolveExit()
      }, 3000)
      child.once('exit', () => {
        clearTimeout(killTimer)
        resolveExit()
      })
      child.kill('SIGTERM')
    })
  }

  return {
    url: bound.url,
    port: bound.port,
    child,
    stop,
  }
}

async function main(): Promise<void> {
  const novelRoot = process.env.NOVEL_ENGINE_ROOT ?? DEFAULT_NOVEL_ENGINE_ROOT
  const googleRoot = process.env.GOOGLE_TOOLS_ROOT ?? DEFAULT_GOOGLE_TOOLS_ROOT
  const mdMetaEntry = process.env.MD_META_CORE_ENTRY ?? DEFAULT_MD_META_CORE_ENTRY

  const bundles = {
    meetingCli: { label: 'meeting-cli', path: resolveCliBinaryBundlePath('meeting-cli') },
    novelCli: { label: 'novel-cli', path: resolveCliBinaryBundlePath('novel-cli') },
    mdWorkbench: { label: 'md-workbench', path: resolveCliBinaryBundlePath('md-workbench') },
    meetingMcp: { label: 'meeting-mcp', path: resolveMcpServerBundlePath('meeting-mcp') },
    writingMcp: { label: 'writing-mcp', path: resolveMcpServerBundlePath('writing-mcp') },
    mdMetaCore: { label: 'md-meta-core', path: mdMetaEntry },
  }

  console.log('[T-03] Probing local external engine bundles:')
  console.log(`  - NOVEL_ENGINE_ROOT : ${novelRoot} (${existsSync(novelRoot) ? 'FOUND' : 'MISSING'})`)
  console.log(`  - GOOGLE_TOOLS_ROOT : ${googleRoot} (${existsSync(googleRoot) ? 'FOUND' : 'MISSING'})`)
  for (const b of Object.values(bundles)) {
    console.log(`  - ${b.label.padEnd(13)} : ${existsSync(b.path) ? 'READY' : 'MISSING'} (${b.path})`)
  }

  // Capture git status --porcelain snapshots BEFORE execution for Zero Root Pollution check
  const beforeGit = {
    novel: await captureGitPorcelain(novelRoot),
    googleTools: await captureGitPorcelain(googleRoot),
    oaSdk: await captureGitPorcelain(REPO_ROOT),
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'oa-ops-transports-'))
  const dagRuntime = createProcedureDagRuntime()

  try {
    // 0. Static Zero Root Pollution guard & contract pins check
    await runScenario('T03-0.isolation-and-pins', [], async () => {
      let novelBlocked = false
      try {
        assertSafeArtifactIsolationPath(join(novelRoot, 'polluted-output'))
      } catch {
        novelBlocked = true
      }
      assert(novelBlocked, 'Zero Root Pollution guard failed to block NOVEL_ENGINE_ROOT direct write')

      let googleBlocked = false
      try {
        assertSafeArtifactIsolationPath(join(googleRoot, 'polluted-output'))
      } catch {
        googleBlocked = true
      }
      assert(googleBlocked, 'Zero Root Pollution guard failed to block GOOGLE_TOOLS_ROOT direct write')

      const pinSummaries: string[] = []
      const registryPath = join(DEFAULT_NOVEL_ENGINE_MD_META_DIR, 'recipes/registry.json')
      if (existsSync(registryPath)) {
        const reg = verifyMdMetaRegistryPins(registryPath)
        assert(reg.valid && B3_RE.test(reg.transferSeal), 'novel-engine-ts md-meta registry pin check failed')
        pinSummaries.push(`novelRegistry=${reg.checkedEntries}(${reg.transferSeal.slice(0, 12)}..)`)
      } else {
        pinSummaries.push('novelRegistry=SKIP(missing)')
      }

      if (existsSync(DEFAULT_GOOGLE_TOOLS_PIN_PATH)) {
        const gPin = verifyGoogleToolsVendorPin(DEFAULT_GOOGLE_TOOLS_PIN_PATH)
        assert(gPin.valid && B3_RE.test(gPin.transferSeal), 'google-tools vendor pin check failed')
        pinSummaries.push(`googlePin=${gPin.verifiedFiles}/${gPin.totalFiles}@${gPin.shortCommit}`)
      } else {
        pinSummaries.push('googlePin=SKIP(missing)')
      }

      return `zeroRootGuard=BLOCKED(novel+google), ${pinSummaries.join(', ')}`
    })

    // 1. Blueprint 1: meeting-hitl-ledger (meeting-cli init -> HITL suspend -> sync+verify -> meeting-mcp status)
    await runScenario(
      'T03-1.meeting-hitl-ledger',
      [bundles.meetingCli, bundles.meetingMcp],
      async () => {
        const bp = loadProcedureBlueprint(join(BLUEPRINTS_DIR, 'meeting-hitl-ledger.procedure.json'))
        const validation = validateProcedureBlueprint(bp)
        assert(validation.valid, `Invalid blueprint meeting-hitl-ledger: ${JSON.stringify(validation.diagnostics)}`)

        const runId = `ops-t03-meeting-${Date.now()}`
        const artifactDir = join(tempRoot, 'artifacts', 'runs', runId)
        const started = await dagRuntime.startProcedureDag({
          blueprint: bp,
          artifactDir,
          correlation: {
            runId,
            workflowId: bp.id,
            processId: `PROC-${runId}`,
          },
        })
        assert(started.status === 'suspended', `Expected suspended, got ${started.status}`)
        assert(
          started.suspendPayload?.stageId === 'ledger-hitl-review',
          `Unexpected suspend stage: ${String(started.suspendPayload?.stageId)}`,
        )
        assert(
          existsSync(join(artifactDir, 'ledger', '05-feedback-queue.md')),
          '05-feedback-queue.md not created inside isolated artifactDir/ledger',
        )

        const resumed = await dagRuntime.resumeProcedureDag(started.runId, {
          approved: true,
          reviewerNote: 'T-03 live HITL ledger review approved',
        })
        assert(resumed.status === 'completed', `Expected completed, got ${resumed.status}`)
        assert(resumed.finalResult?.passed === true, `meeting-hitl-ledger failed: ${JSON.stringify(resumed.finalResult?.stageSummaries)}`)
        assert(
          JSON.stringify(resumed.finalResult.completedStageIds) ===
            JSON.stringify(['ledger-init', 'ledger-hitl-review', 'ledger-mcp-status']),
          `Unexpected completedStageIds: ${JSON.stringify(resumed.finalResult.completedStageIds)}`,
        )

        const transferEntries = Object.entries(resumed.finalResult.transferSeals)
        assert(transferEntries.length >= 5, `Expected >=5 transferSeals, got ${transferEntries.length}`)
        assert(
          transferEntries.every(([, seal]) => B3_RE.test(seal)),
          'Found non-BLAKE3 transferSeal in meeting-hitl-ledger',
        )

        const sectionEntries = Object.entries(resumed.finalResult.sectionHashesByFile)
        assert(
          sectionEntries.some(([k]) => k.endsWith('05-feedback-queue.md')),
          'sectionHashesByFile missing 05-feedback-queue.md',
        )
        for (const [fileKey, entry] of sectionEntries) {
          assert(B3_RE.test(entry.doc_seal), `Invalid doc_seal for ${fileKey}: ${entry.doc_seal}`)
          assert(
            entry.sections.every((s) => RH3_RE.test(s.hash)),
            `Invalid RapidHash V3 section hash in ${fileKey}`,
          )
        }

        return `stages=3/3 PASS, transferSeals=${transferEntries.length}(b3), sectionHashesFiles=${sectionEntries.length}(rh3+b3)`
      },
    )

    // 2. Blueprint 2: video-projection-workbench (writing-mcp -> md-workbench models --audit pinnedMode)
    await runScenario(
      'T03-2.video-projection-workbench',
      [bundles.writingMcp, bundles.mdWorkbench],
      async () => {
        const bp = loadProcedureBlueprint(
          join(BLUEPRINTS_DIR, 'video-projection-workbench.procedure.json'),
        )
        const validation = validateProcedureBlueprint(bp)
        assert(
          validation.valid,
          `Invalid blueprint video-projection-workbench: ${JSON.stringify(validation.diagnostics)}`,
        )

        const runId = `ops-t03-video-${Date.now()}`
        const artifactDir = join(tempRoot, 'artifacts', 'runs', runId)
        const run = await dagRuntime.startProcedureDag({
          blueprint: bp,
          artifactDir,
          correlation: {
            runId,
            workflowId: bp.id,
            processId: `PROC-${runId}`,
          },
        })
        assert(run.status === 'completed', `Expected completed, got ${run.status}`)
        assert(
          run.finalResult?.passed === true,
          `video-projection-workbench failed: ${JSON.stringify(run.finalResult?.stageSummaries)}`,
        )
        assert(
          JSON.stringify(run.finalResult.completedStageIds) ===
            JSON.stringify(['list-video-models', 'audit-pinned-models']),
          `Unexpected stages: ${JSON.stringify(run.finalResult.completedStageIds)}`,
        )

        const mcpOut = run.finalResult.stageOutputs['list-video-models'] as
          | { models?: unknown[] }
          | undefined
        const auditOut = run.finalResult.stageOutputs['audit-pinned-models'] as
          | { ok?: boolean; sourceKind?: string; sourceCommit?: string; count?: number; findings?: unknown[] }
          | undefined
        const modelCount = Array.isArray(mcpOut?.models) ? mcpOut.models.length : 0
        assert(modelCount === 8, `Expected 8 models from writing-mcp, got ${modelCount}`)
        assert(
          auditOut?.ok === true &&
            auditOut.sourceKind === 'vendor_pin' &&
            auditOut.count === 8 &&
            Array.isArray(auditOut.findings) &&
            auditOut.findings.length === 0,
          `md-workbench models --audit unexpected result: ${JSON.stringify(auditOut)}`,
        )

        return `stages=2/2 PASS, writing-mcp models=${modelCount}, md-workbench pin=${auditOut.sourceCommit?.slice(0, 7) ?? 'unknown'}(findings=0)`
      },
    )

    // 3. Blueprint 3: novel-episode-handoff (Transport A PM CONF-ART + Transport B novel-cli catalog-list)
    await runScenario(
      'T03-3.novel-episode-handoff',
      [bundles.novelCli],
      async () => {
        const bp = loadProcedureBlueprint(join(BLUEPRINTS_DIR, 'novel-episode-handoff.procedure.json'))
        const validation = validateProcedureBlueprint(bp)
        assert(
          validation.valid,
          `Invalid blueprint novel-episode-handoff: ${JSON.stringify(validation.diagnostics)}`,
        )

        const pmBridge: PmDomainEngineBridge = {
          dispatchCompilePacket(domain, input) {
            const outDir = typeof input.artifactDir === 'string' ? input.artifactDir : ''
            const processId = String(input.process_id)
            const packetId = `CONF-ART-${String(input.unitId ?? 'ep-01').toUpperCase()}`
            const packet = {
              packet_id: packetId,
              process_id: processId,
              domain,
              unit_id: input.unitId ?? 'ep-01',
              conf_namespace: 'pm-CONF-ART',
            }
            if (outDir) {
              assertSafeArtifactIsolationPath(outDir)
              mkdirSync(outDir, { recursive: true })
              writeFileSync(
                join(outDir, 'pm-work-packet.md'),
                [
                  `# ${packetId} — Novel Episode Handoff Packet`,
                  '',
                  '## Work Packet Metadata',
                  `- domain: ${domain}`,
                  `- process_id: ${processId}`,
                  `- unit_id: ${String(input.unitId ?? 'ep-01')}`,
                  '',
                ].join('\n'),
                'utf8',
              )
            }
            return packet
          },
          dispatchEvaluateReturn(_domain, packet, envelope) {
            assert(
              envelope.process_id === packet.process_id,
              `PM correlation process_id mismatch (${envelope.process_id} !== ${packet.process_id})`,
            )
            const forceHold = envelope.structured_payload?.forceHold === true
            return {
              conformance: forceHold ? 'MISMATCH' : 'MATCHED',
              build_gate: {
                status: forceHold ? 'HELD' : 'READY',
                ...(forceHold ? { reasons: ['Simulated HELD gate check'] } : {}),
              },
              issues: forceHold ? [{ code: 'PM_CONFORMANCE_HELD' }] : [],
            }
          },
        }

        // 3a. Happy path (MATCHED + READY -> Stage 2 novel-cli catalog-list --json)
        const runId = `ops-t03-novel-${Date.now()}`
        const artifactDir = join(tempRoot, 'artifacts', 'runs', runId)
        const okRun = await dagRuntime.startProcedureDag({
          blueprint: bp,
          artifactDir,
          pmBridge,
          correlation: {
            runId,
            workflowId: bp.id,
            processId: `PROC-${runId}`,
          },
        })
        assert(okRun.status === 'completed', `Expected completed, got ${okRun.status}`)
        assert(
          okRun.finalResult?.passed === true,
          `novel-episode-handoff failed: ${JSON.stringify(okRun.finalResult?.stageSummaries)}`,
        )
        assert(
          JSON.stringify(okRun.finalResult.completedStageIds) ===
            JSON.stringify(['pm-packet-eval', 'novel-cli-catalog']),
          `Unexpected stages: ${JSON.stringify(okRun.finalResult.completedStageIds)}`,
        )
        const catalogOut = okRun.finalResult.stageOutputs['novel-cli-catalog'] as
          | { formats?: unknown[] }
          | undefined
        const formatCount = Array.isArray(catalogOut?.formats) ? catalogOut.formats.length : 0
        assert(formatCount > 0, `novel-cli catalog-list returned 0 formats`)

        const transferKeys = Object.keys(okRun.finalResult.transferSeals)
        assert(
          transferKeys.length >= 1 &&
            transferKeys.every((k) => B3_RE.test(okRun.finalResult!.transferSeals[k]!)),
          `Expected BLAKE3 transferSeals for novel-episode-handoff, got ${JSON.stringify(okRun.finalResult.transferSeals)}`,
        )
        const mdKeys = Object.keys(okRun.finalResult.sectionHashesByFile)
        assert(
          mdKeys.some((k) => k.endsWith('pm-work-packet.md')),
          `Expected sectionHashesByFile for pm-work-packet.md, got [${mdKeys.join(', ')}]`,
        )

        // 3b. Negative fail-closed HELD path
        const holdRunId = `${runId}-held`
        const heldRun = await dagRuntime.startProcedureDag({
          blueprint: bp,
          artifactDir: join(tempRoot, 'artifacts', 'runs', holdRunId),
          pmBridge,
          pmProducer: (pkt) => ({
            packet_id: pkt.packet_id,
            process_id: pkt.process_id,
            structured_payload: { forceHold: true },
          }),
          correlation: {
            runId: holdRunId,
            workflowId: bp.id,
            processId: `PROC-${holdRunId}`,
          },
        })
        assert(
          heldRun.status === 'completed' && heldRun.finalResult?.passed === false,
          'PM HELD path did not fail closed',
        )

        return `stages=2/2 PASS, novel-cli formats=${formatCount}, HELD=BLOCKED, transferSeals=${transferKeys.length}(b3), sectionHashes=${mdKeys.length}(rh3+b3)`
      },
    )

    // 4. Live meeting-cli dashboard loopback SSE -> Studio /api/studio/meeting-events/proxy
    await runScenario(
      'T03-4.meeting-dashboard-sse-proxy',
      [bundles.meetingCli],
      async () => {
        const dashboardLedgerDir = join(tempRoot, 'artifacts', 'runs', `dashboard-${Date.now()}`)
        mkdirSync(dashboardLedgerDir, { recursive: true })

        // Initialize isolated ledger dir first so dashboard attaches cleanly
        await execFileAsync(
          process.execPath,
          [
            bundles.meetingCli.path,
            'ledger',
            '--action',
            'init',
            '--dir',
            dashboardLedgerDir,
            '--project-id',
            'PROJ-SSE-01',
            '--project-title',
            'T-03 Live SSE Relay Test',
          ],
          { cwd: dashboardLedgerDir, encoding: 'utf8' },
        )

        const studioRuntime = createSpecOpsStudioRuntime({ defaultQualityMode: 'cost-first' })
        const studioSrv = await startStudioHttpServer({
          port: 0,
          host: '127.0.0.1',
          runtime: studioRuntime,
        })
        const dashboard = await startMeetingDashboard({
          meetingCliBundle: bundles.meetingCli.path,
          ledgerDir: dashboardLedgerDir,
        })

        try {
          // Verify SSRF guard blocks non-loopback upstream URL with HTTP 400
          const ssrfRes = await fetch(
            `${studioSrv.baseUrl}/api/studio/meeting-events/proxy?dashboardUrl=http://example.com`,
          )
          assert(ssrfRes.status === 400, `Expected SSRF guard HTTP 400, got ${ssrfRes.status}`)

          // Start SSE relay waiting for 2 events: initial snapshot + live broadcast from POST /api/config
          const proxyUrl = `${studioSrv.baseUrl}/api/studio/meeting-events/proxy?dashboardUrl=${encodeURIComponent(dashboard.url)}&maxEvents=2&timeoutMs=8000`
          const proxyPromise = fetch(proxyUrl).then(async (res) => ({
            status: res.status,
            body: await res.text(),
          }))

          // Allow proxy to subscribe to /api/events and receive Event #1, then trigger Event #2
          await new Promise((r) => setTimeout(r, 400))
          const triggerRes = await fetch(`${dashboard.url}/api/config`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enable_openai_agents: false }),
          })
          assert(triggerRes.status === 200, `Dashboard /api/config trigger HTTP ${triggerRes.status}`)

          const proxyOut = await proxyPromise
          assert(proxyOut.status === 200, `SSE proxy HTTP ${proxyOut.status}`)

          const chunks = proxyOut.body
            .split('\n')
            .filter((l) => l.startsWith('data: '))
            .map((l) => l.slice(6).trim())
            .filter((raw) => raw.length > 0 && raw !== '[DONE]')
            .map((raw) => JSON.parse(raw) as { type: string; data?: Record<string, unknown> })

          const eventChunks = chunks.filter((c) => c.type === 'data-meeting-event')
          const completeChunk = chunks.find((c) => c.type === 'data-meeting-relay-complete')
          assert(
            eventChunks.length >= 2,
            `Expected >=2 relayed data-meeting-event frames, got ${eventChunks.length} (body=${proxyOut.body.slice(0, 400)})`,
          )
          assert(
            completeChunk?.data?.receivedEvents === 2,
            `Expected relay-complete receivedEvents=2, got ${JSON.stringify(completeChunk)}`,
          )

          return `dashboard=${dashboard.url}(port=${dashboard.port}) -> studio=${studioSrv.baseUrl}, ssrf=400, relayedEvents=${eventChunks.length}`
        } finally {
          await dashboard.stop()
          await studioSrv.close()
        }
      },
    )

    // 5. Verify Zero Root Pollution across external repos (`git status --porcelain` unchanged)
    await runScenario('T03-5.zero-root-pollution-git', [], async () => {
      const afterGit = {
        novel: await captureGitPorcelain(novelRoot),
        googleTools: await captureGitPorcelain(googleRoot),
        oaSdk: await captureGitPorcelain(REPO_ROOT),
      }
      assert(
        afterGit.novel === beforeGit.novel,
        `NOVEL_ENGINE_ROOT git status changed!\nBefore:\n${beforeGit.novel}\nAfter:\n${afterGit.novel}`,
      )
      assert(
        afterGit.googleTools === beforeGit.googleTools,
        `GOOGLE_TOOLS_ROOT git status changed!\nBefore:\n${beforeGit.googleTools}\nAfter:\n${afterGit.googleTools}`,
      )
      assert(
        afterGit.oaSdk === beforeGit.oaSdk,
        `oa-sdk git status changed!\nBefore:\n${beforeGit.oaSdk}\nAfter:\n${afterGit.oaSdk}`,
      )
      return `novel-engine-ts delta=0, google-tools delta=0, oa-sdk delta=0`
    })
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }

  const failed = results.filter((r) => r.status === 'FAIL')
  const skipped = results.filter((r) => r.status === 'SKIP')
  const passed = results.filter((r) => r.status === 'PASS')

  console.log('\n=== T-03 EXTERNAL TRANSPORTS SUMMARY ===')
  for (const r of results) {
    console.log(`  - ${r.id}: ${r.status} (${r.durationMs}ms) | ${r.detail}`)
  }
  console.log(
    `=== RESULT: PASS=${passed.length} SKIP=${skipped.length} FAIL=${failed.length} ===`,
  )
  if (failed.length > 0) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err))
  process.exitCode = 1
})
