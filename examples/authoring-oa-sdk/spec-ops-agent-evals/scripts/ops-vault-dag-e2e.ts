#!/usr/bin/env node
/**
 * T-02 Multi-Stage DAG + SpecVault (`draft/<runId>` -> `main`) Remote Sync E2E
 * (`pnpm run ops:vault:dag`).
 *
 * Connects `ProcedureDagRuntime` + `SpecVaultManager` (`push-on-commit`, `--auth-env VAULT_TOKEN`)
 * to a live authenticated HTTP Spec Vault server (`port: 0`, preferring Rust `spec-vault serve`
 * with TS `oa-authoring vault serve` fallback) and verifies:
 *   1. Auth guard on `/v1/vault/health` (401 without Bearer, 200 with Bearer).
 *   2. HITL suspend auto-pushes `heads/draft/<runId>` to remote HTTP Vault.
 *   3. Rejection path does not advance `main`; discarding abandoned draft ref + `vault gc --apply`
 *      reclaims unreachable draft commits & blobs.
 *   4. Approval path creates a 2-parent merge commit on `heads/main` (`[prevMain, draftCommitId]`)
 *      with `runId`, `langfuseTraceId`, and `irDigest`, pushed to remote HTTP Vault.
 *   5. `vault diff` (base -> main) and local + remote `vault verify` pass with 0 issues.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  initSpecVault,
  openSpecVault,
  type SpecVaultManager,
} from '../../../../packages/authoring-kit/src/vault/index.js'
import { loadEvalEnvironment, summarizeEvalEnvironment } from '../src/env-loader.js'
import {
  createNoopLangfuseTelemetry,
  initLangfuseTelemetry,
  type LangfuseTelemetrySession,
} from '../src/langfuse-telemetry.js'
import { CachedCliMetaPlatformAdapter } from '../src/meta-platform-adapter.js'
import { loadProcedureBlueprint } from '../src/procedure-blueprint.js'
import { createProcedureDagRuntime } from '../src/procedure-dag-compiler.js'
import { CHARACTER_BIBLE_DIR } from '../src/workspace-registry.js'

const execFileAsync = promisify(execFile)

const EVALS_DIR = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(EVALS_DIR, '../../..')
const OA_AUTHORING_CLI = join(REPO_ROOT, 'packages/authoring-kit/dist/cli/index.js')
const RUST_SPEC_VAULT_BIN = join(REPO_ROOT, 'crates/spec-vault-rs/target/debug/spec-vault')

const B3_RE = /^b3:[0-9a-f]{64}$/

interface StepResult {
  readonly id: string
  readonly ok: boolean
  readonly durationMs: number
  readonly detail: string
}

const results: StepResult[] = []

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

async function runStep(id: string, fn: () => Promise<string>): Promise<void> {
  const t0 = Date.now()
  try {
    const detail = await fn()
    const durationMs = Date.now() - t0
    results.push({ id, ok: true, durationMs, detail })
    console.log(`[PASS] (${durationMs}ms) ${id}: ${detail}`)
  } catch (err) {
    const durationMs = Date.now() - t0
    const detail = err instanceof Error ? err.message : String(err)
    results.push({ id, ok: false, durationMs, detail })
    console.error(`[FAIL] (${durationMs}ms) ${id}: ${detail}`)
    throw err
  }
}

interface SpawnedVaultServer {
  readonly kind: 'rust' | 'ts'
  readonly url: string
  readonly port: number
  readonly child: ChildProcess
  readonly stop: () => Promise<void>
}

async function startAuthenticatedVaultServer(params: {
  readonly remoteVaultDir: string
  readonly authEnvName: string
  readonly authToken: string
}): Promise<SpawnedVaultServer> {
  const useRust = existsSync(RUST_SPEC_VAULT_BIN)
  const serverEnv: NodeJS.ProcessEnv = {
    ...process.env,
    [params.authEnvName]: params.authToken,
  }

  // Initialize remote vault directory before starting server
  if (useRust) {
    await execFileAsync(
      RUST_SPEC_VAULT_BIN,
      ['init', '--workspace', params.remoteVaultDir, '--json'],
      { env: serverEnv, encoding: 'utf8' },
    )
  } else {
    await execFileAsync(
      process.execPath,
      [OA_AUTHORING_CLI, 'vault', 'init', '--workspace', params.remoteVaultDir, '--json'],
      { env: serverEnv, encoding: 'utf8' },
    )
  }

  const cmd = useRust ? RUST_SPEC_VAULT_BIN : process.execPath
  const args = useRust
    ? [
        'serve',
        '--vault-dir',
        join(params.remoteVaultDir, '.spec-vault'),
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--auth-env',
        params.authEnvName,
        '--json',
      ]
    : [
        OA_AUTHORING_CLI,
        'vault',
        'serve',
        '--vault-dir',
        join(params.remoteVaultDir, '.spec-vault'),
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--auth-env',
        params.authEnvName,
        '--json',
      ]

  const child = spawn(cmd, args, {
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const bound = await new Promise<{ url: string; port: number }>((resolveBound, rejectBound) => {
    let stdoutBuf = ''
    let stderrBuf = ''
    let settled = false

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        rejectBound(
          new Error(
            `Vault server (${useRust ? 'rust' : 'ts'}) startup timeout (stdout=${stdoutBuf.slice(0, 200)}, stderr=${stderrBuf.slice(0, 200)})`,
          ),
        )
      }
    }, 10_000)

    const finish = (err?: Error, val?: { url: string; port: number }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) rejectBound(err)
      else resolveBound(val!)
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      for (const rawLine of stdoutBuf.split('\n')) {
        const line = rawLine.trim()
        if (!line.startsWith('{')) continue
        try {
          const parsed = JSON.parse(line) as { ok?: boolean; url?: string; port?: number }
          if (parsed.ok && typeof parsed.url === 'string' && typeof parsed.port === 'number') {
            finish(undefined, { url: parsed.url, port: parsed.port })
            return
          }
        } catch {
          // wait for full JSON line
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
          `Vault server exited prematurely (code=${code ?? 'null'}, stderr=${stderrBuf.slice(0, 300)})`,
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
    kind: useRust ? 'rust' : 'ts',
    url: bound.url,
    port: bound.port,
    child,
    stop,
  }
}

function createSyntheticTraceTelemetryFallback(): LangfuseTelemetrySession {
  const base = createNoopLangfuseTelemetry()
  return {
    ...base,
    async runTracedTrial(meta, fn) {
      const syntheticId = `local-dag-trace-${randomUUID().replace(/-/g, '')}`
      const result = await fn({ getTraceId: () => syntheticId })
      return { result, traceId: syntheticId }
    },
  }
}

function appendDraftCharacterAndRelation(params: {
  readonly wsDir: string
  readonly charId: string
  readonly displayName: string
  readonly relId: string
}): void {
  const castPath = join(params.wsDir, 'docs', 'characters', 'act1-cast.md')
  const relPath = join(params.wsDir, 'docs', 'relations', 'act1-relations.md')

  appendFileSync(
    castPath,
    [
      '',
      `### ${params.charId} — ${params.displayName}`,
      '',
      '```yaml meta schema=char-profile',
      `id: ${params.charId}`,
      `displayName: ${params.displayName}`,
      'role: mentor',
      'archetype: TBD',
      'faction: Archive Conclave',
      'status: draft',
      '```',
      '',
    ].join('\n'),
    'utf8',
  )

  appendFileSync(
    relPath,
    [
      '',
      `### ${params.relId} — Kael & ${params.displayName} Bond`,
      '',
      '```yaml meta schema=char-relation',
      `id: ${params.relId}`,
      'fromCharacter: CHAR-KAEL',
      'toCharacter: CHAR-UNKNOWN',
      'relationKind: mentor-student',
      'tension: medium',
      'status: draft',
      '```',
      '',
    ].join('\n'),
    'utf8',
  )
}

async function main(): Promise<void> {
  const startedAtIso = new Date(Date.now() - 5_000).toISOString()
  const tempRoot = mkdtempSync(join(tmpdir(), 'oa-ops-vault-dag-'))
  const authEnvName = 'VAULT_TOKEN'
  const prevVaultToken = process.env[authEnvName]
  const vaultToken = `vault-dag-e2e-${randomUUID()}`
  process.env[authEnvName] = vaultToken

  const env = loadEvalEnvironment({ requireOpenAi: false })
  const safeEnv = summarizeEvalEnvironment(env)
  const realLangfuse = env.langfuse.enabled ? initLangfuseTelemetry(env) : undefined
  const telemetry: LangfuseTelemetrySession =
    realLangfuse ?? createSyntheticTraceTelemetryFallback()

  console.log(
    `[T-02] Starting ProcedureDagRuntime + SpecVault E2E (langfuse=${safeEnv.langfuseEnabled ? safeEnv.langfuseBaseUrl : 'synthetic-local'})`,
  )

  const remoteVaultDir = join(tempRoot, 'remote-vault')
  const wsDir = join(tempRoot, basename(CHARACTER_BIBLE_DIR))
  cpSync(CHARACTER_BIBLE_DIR, wsDir, {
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

  const authHeaders = { authorization: `Bearer ${vaultToken}` }
  const server = await startAuthenticatedVaultServer({
    remoteVaultDir,
    authEnvName,
    authToken: vaultToken,
  })
  let vault: SpecVaultManager = await initSpecVault({ workspaceDir: wsDir })
  let vaultClosed = false
  const closeVaultIfOpen = async () => {
    if (!vaultClosed) {
      await vault.close()
      vaultClosed = true
    }
  }
  const reopenVault = async () => {
    await closeVaultIfOpen()
    vault = await openSpecVault({ workspaceDir: wsDir })
    vaultClosed = false
  }

  let baseCommitId = ''
  let rejectedRunId = ''
  let rejectedDraftCommitId = ''
  let approvedRunId = ''
  let approvedDraftCommitId = ''
  let approvedMergeCommitId = ''
  let approvedTraceId = ''

  try {
    // 1. Verify Vault server auth guard + baseline push-on-commit
    await runStep('T02-1.auth-and-baseline', async () => {
      const unauthRes = await fetch(`${server.url}/v1/vault/health`)
      assert(unauthRes.status === 401, `Expected 401 on unauth /health, got ${unauthRes.status}`)

      const authRes = await fetch(`${server.url}/v1/vault/health`, { headers: authHeaders })
      assert(authRes.status === 200, `Expected 200 on auth /health, got ${authRes.status}`)
      const health = (await authRes.json()) as { ok: boolean; protocol: string }
      assert(health.ok && health.protocol === 'spec-vault-sync/v1', 'Vault health payload invalid')

      await vault.addRemote({
        name: 'origin',
        kind: 'http',
        endpoint: server.url,
        syncMode: 'push-on-commit',
        authEnvVar: authEnvName,
      })

      const base = await vault.commitWorkspace({
        message: 'Baseline character-bible before DAG E2E',
        tspEntrypoint: 'tsp/character-bible.tsp',
        source: 'sdk',
      })
      assert(
        base.remoteOutcomes[0]?.status === 'synced',
        `Baseline push-on-commit expected synced, got ${JSON.stringify(base.remoteOutcomes)}`,
      )
      baseCommitId = base.commit.commitId

      const remoteMainRes = await fetch(
        `${server.url}/v1/vault/refs/${encodeURIComponent('heads/main')}`,
        { headers: authHeaders },
      )
      assert(remoteMainRes.status === 200, `Remote heads/main HTTP ${remoteMainRes.status}`)
      const remoteMain = (await remoteMainRes.json()) as { commitId: string }
      assert(remoteMain.commitId === baseCommitId, 'Remote heads/main mismatch after baseline')

      return `server=${server.kind}(port=${server.port}), unauth=401, auth=200, baseMain=${baseCommitId.slice(0, 14)}..`
    })

    const adapter = new CachedCliMetaPlatformAdapter()
    const blueprint = loadProcedureBlueprint(
      join(wsDir, 'blueprints/character-bible-procedure.procedure.json'),
    )

    // Helper factory for deterministic slot filling per character/relation pair
    const createRuntimeForPair = (params: {
      readonly charId: string
      readonly archetype: string
      readonly motivation: string
      readonly relId: string
      readonly narrative: string
    }) =>
      createProcedureDagRuntime({
        adapter,
        telemetry,
        vault,
        vaultBranch: 'main',
        vaultTspEntrypoint: 'tsp/character-bible.tsp',
        workspaceDirs: { 'character-bible': wsDir },
        mockSlotFiller: ({ stageId }) => {
          if (stageId === 'stage-1-characters') {
            return {
              model: 'gpt-6-luna',
              durationMs: 5,
              batchProposal: {
                stageId,
                proposals: [
                  {
                    entityId: params.charId,
                    frontmatterSets: [],
                    sectionSets: [
                      { path: 'archetype', value: params.archetype },
                      { path: 'status', value: 'active' },
                    ],
                    proseUpdates: [
                      {
                        headingOrSlotId: 'personalityMotivation',
                        content: params.motivation,
                        mode: 'replace',
                      },
                    ],
                  },
                ],
              },
            }
          }
          if (stageId === 'stage-2-relations') {
            return {
              model: 'gpt-6-luna',
              durationMs: 6,
              batchProposal: {
                stageId,
                proposals: [
                  {
                    entityId: params.relId,
                    frontmatterSets: [],
                    sectionSets: [
                      { path: 'toCharacter', value: params.charId },
                      { path: 'status', value: 'active' },
                    ],
                    proseUpdates: [
                      {
                        headingOrSlotId: 'relationNarrative',
                        content: params.narrative,
                        mode: 'replace',
                      },
                    ],
                  },
                ],
              },
            }
          }
          throw new Error(`Unexpected stage '${stageId}'`)
        },
      })

    // 2. Rejection scenario: HITL suspend -> remote heads/draft/<runId> -> reject -> vault gc --apply
    await runStep('T02-2.reject-draft-and-gc', async () => {
      appendDraftCharacterAndRelation({
        wsDir,
        charId: 'CHAR-REJECTED',
        displayName: '반려 테스트 인물',
        relId: 'REL-KAEL-REJECTED',
      })
      adapter.invalidateWorkspace(wsDir)

      const rejectRuntime = createRuntimeForPair({
        charId: 'CHAR-REJECTED',
        archetype: 'Abandoned Spy',
        motivation: 'HITL 반려 후 vault gc --apply 회수를 검증하기 위한 임시 캐릭터입니다.',
        relId: 'REL-KAEL-REJECTED',
        narrative: '반려 예정 임시 관계 서사로, main 브랜치에 병합되지 않아야 합니다.',
      })

      const suspended = await rejectRuntime.startProcedureDag({
        workspace: 'character-bible',
        blueprint,
        commitToTarget: true,
      })
      assert(suspended.status === 'suspended', `Expected suspended, got ${suspended.status}`)
      assert(
        suspended.vaultDraftBranch === `draft/${suspended.runId}`,
        `Unexpected draft branch: ${String(suspended.vaultDraftBranch)}`,
      )
      assert(
        typeof suspended.vaultDraftCommitId === 'string' && B3_RE.test(suspended.vaultDraftCommitId),
        `Invalid vaultDraftCommitId: ${String(suspended.vaultDraftCommitId)}`,
      )
      rejectedRunId = suspended.runId
      rejectedDraftCommitId = suspended.vaultDraftCommitId

      // Verify remote HTTP server received heads/draft/<runId>
      const remoteDraftRefName = `heads/draft/${rejectedRunId}`
      const remoteDraftRes = await fetch(
        `${server.url}/v1/vault/refs/${encodeURIComponent(remoteDraftRefName)}`,
        { headers: authHeaders },
      )
      assert(
        remoteDraftRes.status === 200,
        `Remote ${remoteDraftRefName} expected 200, got ${remoteDraftRes.status}`,
      )
      const remoteDraftRef = (await remoteDraftRes.json()) as { commitId: string }
      assert(
        remoteDraftRef.commitId === rejectedDraftCommitId,
        `Remote draft commitId mismatch (${remoteDraftRef.commitId} !== ${rejectedDraftCommitId})`,
      )

      // Reject HITL
      const rejected = await rejectRuntime.resumeProcedureDag(rejectedRunId, {
        approved: false,
        commitToTarget: true,
        reviewerNote: 'Rejected in T-02 E2E test to verify GC reclamation',
      })
      assert(rejected.status === 'completed', `Rejected run expected completed, got ${rejected.status}`)
      assert(rejected.finalResult?.approved === false, 'Rejected run unexpectedly approved')
      assert(rejected.finalResult?.passed === false, 'Rejected run unexpectedly passed')
      assert(
        (rejected.finalResult?.committedFiles?.length ?? 0) === 0,
        'Rejected run must not commit files to target workspace',
      )
      assert(
        !rejected.finalResult?.vaultCommitId,
        'Rejected run must not create a main vault commit',
      )

      // Verify remote heads/main unchanged
      const remoteMainCheck = (await (
        await fetch(`${server.url}/v1/vault/refs/${encodeURIComponent('heads/main')}`, {
          headers: authHeaders,
        })
      ).json()) as { commitId: string }
      assert(
        remoteMainCheck.commitId === baseCommitId,
        'Remote heads/main unexpectedly moved on HITL rejection',
      )

      // Delete abandoned draft ref + remote-tracking ref locally, close in-process SQLite WAL handle
      // before running CLI `vault gc` (dry-run & --apply), then reopen cleanly.
      const deletedHead = await vault.store.deleteRef(`heads/draft/${rejectedRunId}`)
      await vault.store.deleteRef(`remotes/origin/draft/${rejectedRunId}`)
      assert(deletedHead, `Failed to delete local heads/draft/${rejectedRunId}`)
      await closeVaultIfOpen()

      const cliEnv = { ...process.env, [authEnvName]: vaultToken }
      const { stdout: dryGcRaw } = await execFileAsync(
        process.execPath,
        [OA_AUTHORING_CLI, 'vault', 'gc', '--workspace', wsDir, '--json'],
        { env: cliEnv, encoding: 'utf8' },
      )
      const dryGc = JSON.parse(dryGcRaw) as {
        ok: boolean
        dryRun: boolean
        prunedBlobs: number
        reclaimedBytes: number
      }
      assert(
        dryGc.ok && dryGc.dryRun === true && dryGc.prunedBlobs >= 1,
        `Dry-run GC expected >=1 prunable blob, got ${dryGcRaw}`,
      )

      const { stdout: applyGcRaw } = await execFileAsync(
        process.execPath,
        [OA_AUTHORING_CLI, 'vault', 'gc', '--workspace', wsDir, '--apply', '--json'],
        { env: cliEnv, encoding: 'utf8' },
      )
      const appliedGc = JSON.parse(applyGcRaw) as {
        ok: boolean
        dryRun: boolean
        prunedBlobs: number
        reclaimedBytes: number
      }
      assert(
        appliedGc.ok &&
          appliedGc.dryRun === false &&
          appliedGc.prunedBlobs === dryGc.prunedBlobs &&
          appliedGc.reclaimedBytes > 0,
        `Applied GC mismatch: ${applyGcRaw}`,
      )

      await reopenVault()
      const purgedCommit = await vault.store.getCommit(rejectedDraftCommitId as `b3:${string}`)
      assert(purgedCommit === null, 'Rejected draft commit was not purged by vault gc --apply')

      // Restore working tree back to clean baseline before approval scenario
      await vault.restoreSnapshot({ commitId: baseCommitId as `b3:${string}`, cleanExtraFiles: true })
      adapter.invalidateWorkspace(wsDir)

      return `remoteDraft=${rejectedDraftCommitId.slice(0, 14)}.., mainUnchanged=OK, gc(--apply) prunedBlobs=${appliedGc.prunedBlobs} reclaimedBytes=${appliedGc.reclaimedBytes}`
    })

    // 3. Approval scenario: HITL suspend -> remote draft/<runId> -> approve -> 2-parent merge on heads/main
    await runStep('T02-3.approve-merge-commit', async () => {
      appendDraftCharacterAndRelation({
        wsDir,
        charId: 'CHAR-MIRA',
        displayName: '미라 손',
        relId: 'REL-KAEL-MIRA',
      })
      adapter.invalidateWorkspace(wsDir)

      const approveRuntime = createRuntimeForPair({
        charId: 'CHAR-MIRA',
        archetype: 'Exiled Archivist',
        motivation:
          '금서 아카이브 붕괴의 유일한 생존자로서 세라와 카엘에게 진실을 넘길 시점을 저울질합니다.',
        relId: 'REL-KAEL-MIRA',
        narrative:
          '카엘의 기사단 제명 사건 당시 미라가 탄원 기록을 숨겨 준 뒤 불편한 부채 관계로 얽혀 있습니다.',
      })

      const suspended = await approveRuntime.startProcedureDag({
        workspace: 'character-bible',
        blueprint,
        commitToTarget: true,
      })
      assert(suspended.status === 'suspended', `Expected suspended, got ${suspended.status}`)
      assert(
        suspended.vaultDraftBranch === `draft/${suspended.runId}`,
        `Unexpected draft branch: ${String(suspended.vaultDraftBranch)}`,
      )
      assert(
        typeof suspended.vaultDraftCommitId === 'string' && B3_RE.test(suspended.vaultDraftCommitId),
        `Invalid approved draft commitId: ${String(suspended.vaultDraftCommitId)}`,
      )
      approvedRunId = suspended.runId
      approvedDraftCommitId = suspended.vaultDraftCommitId

      // Confirm remote HTTP server has heads/draft/<runId>
      const remoteDraftRes = await fetch(
        `${server.url}/v1/vault/refs/${encodeURIComponent(`heads/draft/${approvedRunId}`)}`,
        { headers: authHeaders },
      )
      assert(remoteDraftRes.status === 200, `Remote approved draft ref HTTP ${remoteDraftRes.status}`)
      const remoteDraft = (await remoteDraftRes.json()) as { commitId: string }
      assert(remoteDraft.commitId === approvedDraftCommitId, 'Remote approved draft ref mismatch')

      // Approve HITL
      const completed = await approveRuntime.resumeProcedureDag(approvedRunId, {
        approved: true,
        commitToTarget: true,
        reviewerNote: 'Approve CHAR-MIRA & REL-KAEL-MIRA in T-02 E2E',
      })
      assert(completed.status === 'completed', `Expected completed, got ${completed.status}`)
      assert(completed.finalResult?.passed === true, 'Approved DAG run did not pass')
      assert(completed.finalResult?.approved === true, 'Approved DAG run not marked approved')
      assert(completed.finalResult?.vaultBranch === 'main', 'Expected vaultBranch=main')
      assert(
        typeof completed.finalResult?.vaultCommitId === 'string' &&
          B3_RE.test(completed.finalResult.vaultCommitId),
        `Invalid merge vaultCommitId: ${String(completed.finalResult?.vaultCommitId)}`,
      )
      assert(
        completed.finalResult?.vaultRemoteSync?.[0]?.status === 'synced',
        `Expected remote sync status=synced, got ${JSON.stringify(completed.finalResult?.vaultRemoteSync)}`,
      )
      approvedMergeCommitId = completed.finalResult.vaultCommitId

      // Verify remote HTTP server heads/main and full 2-parent merge commit metadata
      const remoteMainRes = await fetch(
        `${server.url}/v1/vault/refs/${encodeURIComponent('heads/main')}`,
        { headers: authHeaders },
      )
      assert(remoteMainRes.status === 200, `Remote heads/main HTTP ${remoteMainRes.status}`)
      const remoteMainRef = (await remoteMainRes.json()) as { commitId: string }
      assert(
        remoteMainRef.commitId === approvedMergeCommitId,
        `Remote heads/main mismatch (${remoteMainRef.commitId} !== ${approvedMergeCommitId})`,
      )

      const remoteCommitRes = await fetch(
        `${server.url}/v1/vault/commits/${encodeURIComponent(approvedMergeCommitId)}`,
        { headers: authHeaders },
      )
      assert(remoteCommitRes.status === 200, `Remote merge commit GET HTTP ${remoteCommitRes.status}`)
      const remoteCommit = (await remoteCommitRes.json()) as {
        commitId: string
        branch: string
        parents: string[]
        irDigest?: string
        provenance: {
          runId?: string
          langfuseTraceId?: string
          irHash?: string
        }
      }

      assert(
        remoteCommit.parents.length === 2,
        `Expected 2-parent merge commit, got parents=${JSON.stringify(remoteCommit.parents)}`,
      )
      assert(
        remoteCommit.parents[0] === baseCommitId &&
          remoteCommit.parents[1] === approvedDraftCommitId,
        `Unexpected merge parents: ${JSON.stringify(remoteCommit.parents)} (expected [${baseCommitId}, ${approvedDraftCommitId}])`,
      )
      assert(
        remoteCommit.provenance.runId === approvedRunId,
        `Merge commit runId mismatch (${String(remoteCommit.provenance.runId)} !== ${approvedRunId})`,
      )
      assert(
        typeof remoteCommit.provenance.langfuseTraceId === 'string' &&
          remoteCommit.provenance.langfuseTraceId.length > 0,
        'Merge commit missing provenance.langfuseTraceId',
      )
      assert(
        typeof remoteCommit.irDigest === 'string' && B3_RE.test(remoteCommit.irDigest),
        `Merge commit missing valid irDigest: ${String(remoteCommit.irDigest)}`,
      )
      approvedTraceId = remoteCommit.provenance.langfuseTraceId

      return `mergeCommit=${approvedMergeCommitId.slice(0, 14)}.. parents=2([base,draft]), runId=${approvedRunId}, traceId=${approvedTraceId.slice(0, 12)}.., irDigest=${remoteCommit.irDigest.slice(0, 14)}..`
    })

    // 4. Verify CLI `vault diff` & local + remote `vault verify` (0 issues)
    await runStep('T02-4.vault-diff-and-verify', async () => {
      await closeVaultIfOpen()
      const cliEnv = { ...process.env, [authEnvName]: vaultToken }

      const { stdout: diffRaw } = await execFileAsync(
        process.execPath,
        [
          OA_AUTHORING_CLI,
          'vault',
          'diff',
          '--workspace',
          wsDir,
          '--base',
          baseCommitId,
          '--target',
          'heads/main',
          '--json',
        ],
        { env: cliEnv, encoding: 'utf8' },
      )
      const diffJson = JSON.parse(diffRaw) as {
        ok: boolean
        diff: {
          fileDiffs: Array<{ path: string; status: string }>
          irDiff?: { breakingCount: number; changes: unknown[] }
        }
      }
      assert(diffJson.ok, 'vault diff returned ok=false')
      const changedPaths = diffJson.diff.fileDiffs.map((f) => f.path)
      assert(
        changedPaths.includes('docs/characters/act1-cast.md') &&
          changedPaths.includes('docs/relations/act1-relations.md'),
        `vault diff missing expected character-bible files: [${changedPaths.join(', ')}]`,
      )
      assert(
        diffJson.diff.irDiff !== undefined && diffJson.diff.irDiff.breakingCount === 0,
        `Unexpected IR diff breaking count: ${JSON.stringify(diffJson.diff.irDiff)}`,
      )

      const { stdout: localVerifyRaw } = await execFileAsync(
        process.execPath,
        [OA_AUTHORING_CLI, 'vault', 'verify', '--workspace', wsDir, '--json'],
        { env: cliEnv, encoding: 'utf8' },
      )
      const localVerify = JSON.parse(localVerifyRaw) as {
        ok: boolean
        checkedCommits: number
        checkedBlobs: number
        issues: unknown[]
      }
      assert(
        localVerify.ok && localVerify.issues.length === 0,
        `Local vault verify failed: ${localVerifyRaw}`,
      )

      // Stop HTTP server cleanly before verifying remote SQLite/CAS store directly
      await server.stop()

      const remoteVerifyCmd = server.kind === 'rust' ? RUST_SPEC_VAULT_BIN : process.execPath
      const remoteVerifyArgs =
        server.kind === 'rust'
          ? ['verify', '--workspace', remoteVaultDir, '--json']
          : [OA_AUTHORING_CLI, 'vault', 'verify', '--workspace', remoteVaultDir, '--json']
      const { stdout: remoteVerifyRaw } = await execFileAsync(remoteVerifyCmd, remoteVerifyArgs, {
        env: cliEnv,
        encoding: 'utf8',
      })
      const remoteVerify = JSON.parse(remoteVerifyRaw) as {
        ok: boolean
        issues: unknown[]
        checkedCommits?: number
        checked_commits?: number
      }
      assert(
        remoteVerify.ok && remoteVerify.issues.length === 0,
        `Remote vault verify failed: ${remoteVerifyRaw}`,
      )

      return `diffFiles=${changedPaths.length}(breaking=0), localVerify=OK(commits=${localVerify.checkedCommits},blobs=${localVerify.checkedBlobs},issues=0), remoteVerify(${server.kind})=OK(issues=0)`
    })

    // 5. Optional Langfuse Cloud ingestion check when enabled
    if (realLangfuse?.enabled && approvedTraceId) {
      await runStep('T02-5.langfuse-cloud-verify', async () => {
        await realLangfuse.flushAndShutdown()
        const verify = await realLangfuse.verifyCloudIngestion({
          fromStartTime: startedAtIso,
          expectedTraceIds: [approvedTraceId],
          timeoutMs: 18_000,
        })
        assert(
          verify.observationCount > 0,
          `Langfuse Cloud trace ${approvedTraceId} had 0 observations`,
        )
        return `traceId=${approvedTraceId}, verified=${verify.verified}, obs=${verify.observationCount}, scores=${verify.scoreCount}`
      })
    }
  } finally {
    await closeVaultIfOpen()
    await server.stop()
    if (prevVaultToken === undefined) {
      delete process.env[authEnvName]
    } else {
      process.env[authEnvName] = prevVaultToken
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }

  const failed = results.filter((r) => !r.ok)
  console.log('\n=== T-02 VAULT + DAG E2E SUMMARY ===')
  for (const r of results) {
    console.log(`  - ${r.id}: ${r.ok ? 'PASS' : 'FAIL'} (${r.durationMs}ms) | ${r.detail}`)
  }
  console.log(
    `=== RESULT: ${results.length - failed.length}/${results.length} PASSED | mergeCommit=${approvedMergeCommitId} | traceId=${approvedTraceId} ===`,
  )
  if (failed.length > 0) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err))
  process.exitCode = 1
})
