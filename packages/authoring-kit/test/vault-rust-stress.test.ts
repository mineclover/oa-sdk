import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { scanWorkspace } from '../src/scanner.js'
import {
  HttpSpecVaultRemoteTransport,
  initSpecVault,
  openSpecVault,
  type Blake3Seal,
  type SpecVaultManager,
  type VaultCasRefResult,
} from '../src/vault/index.js'

const PKG_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(PKG_ROOT, '../..')
const RUST_MANIFEST = join(REPO_ROOT, 'crates/spec-vault-rs/Cargo.toml')
const RUST_BIN = join(REPO_ROOT, 'crates/spec-vault-rs/target/debug/spec-vault')

const execFileAsync = promisify(execFile)

interface CliExecResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

async function runRustCli(
  args: readonly string[],
  envOverrides?: Record<string, string | undefined>,
): Promise<CliExecResult> {
  const bin = await ensureRustBinary()
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env }
  if (envOverrides) {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) {
        delete mergedEnv[k]
      } else {
        mergedEnv[k] = v
      }
    }
  }
  try {
    const { stdout, stderr } = await execFileAsync(bin, [...args], {
      encoding: 'utf8',
      env: mergedEnv,
      maxBuffer: 16 * 1024 * 1024,
    })
    return { exitCode: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string }
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
    }
  }
}

let rustBuildPromise: Promise<string> | null = null

async function ensureRustBinary(): Promise<string> {
  if (existsSync(RUST_BIN)) return RUST_BIN
  if (!rustBuildPromise) {
    rustBuildPromise = execFileAsync(
      'cargo',
      ['build', '--manifest-path', RUST_MANIFEST],
      { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    ).then(() => RUST_BIN)
  }
  return rustBuildPromise
}

const tempRoots: string[] = []
const openManagers: SpecVaultManager[] = []
const childProcs: ChildProcess[] = []
const savedVaultToken = process.env.VAULT_TOKEN

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

async function stopChildProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  await new Promise<void>((resolveExit) => {
    const forceTimer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL')
      }
    }, 3_000)
    proc.once('exit', () => {
      clearTimeout(forceTimer)
      resolveExit()
    })
    proc.kill('SIGTERM')
  })
}

async function spawnAuthenticatedRustServer(params: {
  readonly vaultDir: string
  readonly authEnvName: string
  readonly authToken: string
}): Promise<{ readonly url: string; readonly port: number; readonly proc: ChildProcess }> {
  const bin = await ensureRustBinary()
  const proc = spawn(
    bin,
    [
      'serve',
      '--vault-dir',
      params.vaultDir,
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--auth-env',
      params.authEnvName,
      '--json',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        [params.authEnvName]: params.authToken,
      },
    },
  )
  childProcs.push(proc)

  const started = await new Promise<{ url: string; port: number }>((resolveStart, rejectStart) => {
    let stdoutBuf = ''
    let stderrBuf = ''
    const timer = setTimeout(() => {
      rejectStart(new Error(`Timed out waiting for spec-vault serve startup. stderr=${stderrBuf}`))
    }, 10_000)

    proc.stdout?.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8')
      const nl = stdoutBuf.indexOf('\n')
      if (nl >= 0) {
        const line = stdoutBuf.slice(0, nl).trim()
        clearTimeout(timer)
        try {
          const parsed = JSON.parse(line) as { ok?: boolean; url?: string; port?: number }
          if (parsed.ok && parsed.url && typeof parsed.port === 'number') {
            resolveStart({ url: parsed.url, port: parsed.port })
          } else {
            rejectStart(new Error(`Unexpected startup payload: ${line}`))
          }
        } catch (error) {
          rejectStart(error)
        }
      }
    })

    proc.stderr?.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8')
    })

    proc.once('exit', (code, signal) => {
      clearTimeout(timer)
      rejectStart(
        new Error(
          `spec-vault serve exited early (code=${String(code)}, signal=${String(signal)}). stderr=${stderrBuf}`,
        ),
      )
    })
  })

  return { ...started, proc }
}

afterEach(async () => {
  while (childProcs.length > 0) {
    await stopChildProcess(childProcs.pop()!)
  }
  while (openManagers.length > 0) {
    await openManagers.pop()!.close()
  }
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
  if (savedVaultToken === undefined) {
    delete process.env.VAULT_TOKEN
  } else {
    process.env.VAULT_TOKEN = savedVaultToken
  }
})

describe('T-04: Rust spec-vault Stress, 5-Client Concurrent CAS 409, Offline Sync Recovery & Pack/Unpack Parity', () => {
  it(
    'enforces fail-closed 1-winner / 4-losers CAS 409 across 5 concurrent clients (3 TS SpecVaultManager + 2 Rust CLI) with Bearer auth',
    async () => {
      const token = `stress-cas-token-${Date.now()}`
      process.env.VAULT_TOKEN = token

      const remoteWsDir = makeTempDir('t04-rust-remote-')
      const initRemote = await runRustCli(['init', '--workspace', remoteWsDir, '--json'])
      expect(initRemote.exitCode).toBe(0)

      const server = await spawnAuthenticatedRustServer({
        vaultDir: join(remoteWsDir, '.spec-vault'),
        authEnvName: 'VAULT_TOKEN',
        authToken: token,
      })

      // 1. Verify /v1/vault/health enforces Bearer auth (401 unauth/wrong token, 200 with valid Bearer token)
      const unauthHealth = await fetch(`${server.url}/v1/vault/health`)
      expect(unauthHealth.status).toBe(401)
      const wrongHealth = await fetch(`${server.url}/v1/vault/health`, {
        headers: { authorization: 'Bearer wrong-token' },
      })
      expect(wrongHealth.status).toBe(401)
      const authHealth = await fetch(`${server.url}/v1/vault/health`, {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(authHealth.status).toBe(200)
      const healthBody = (await authHealth.json()) as { ok: boolean; protocol: string }
      expect(healthBody.ok).toBe(true)
      expect(healthBody.protocol).toBe('spec-vault-sync/v1')

      // 2. Seed a common base commit C0 on remote heads/main
      const seedDir = makeTempDir('t04-seed-')
      writeFileSync(join(seedDir, 'shared.md'), '# Shared Spec\n\n## Status\n\nBase C0.\n', 'utf8')
      const seedVault = await initSpecVault({ workspaceDir: seedDir })
      openManagers.push(seedVault)
      await seedVault.addRemote({
        name: 'origin',
        kind: 'http',
        endpoint: server.url,
        syncMode: 'manual',
        authEnvVar: 'VAULT_TOKEN',
      })
      const baseCommit = await seedVault.commitWorkspace({
        message: 'Common base C0',
        createdAt: '2026-12-10T12:00:00.000Z',
      })
      const seedPush = await seedVault.push({ remote: 'origin', branch: 'main' })
      expect(seedPush.status).toBe('synced')
      const baseCommitId = baseCommit.commit.commitId

      // 3. Prepare 3 TS SpecVaultManager clients + 2 Rust spec-vault CLI clients, all starting from C0
      const tsManagers: SpecVaultManager[] = []
      const tsCommitIds: Blake3Seal[] = []
      for (let i = 1; i <= 3; i += 1) {
        const wsDir = makeTempDir(`t04-ts-client-${i}-`)
        const mgr = await initSpecVault({ workspaceDir: wsDir })
        openManagers.push(mgr)
        await mgr.addRemote({
          name: 'origin',
          kind: 'http',
          endpoint: server.url,
          syncMode: 'manual',
          authEnvVar: 'VAULT_TOKEN',
        })
        const pull = await mgr.pull({ remote: 'origin', branch: 'main' })
        expect(pull.status).toBe('fast-forwarded')
        writeFileSync(
          join(wsDir, 'shared.md'),
          `# Shared Spec\n\n## Status\n\nDiverged update from TS client #${i}.\n`,
          'utf8',
        )
        const c = await mgr.commitWorkspace({
          message: `TS client #${i} race commit`,
          createdAt: `2026-12-10T12:01:0${i}.000Z`,
        })
        tsManagers.push(mgr)
        tsCommitIds.push(c.commit.commitId)
      }

      const rustWsDirs: string[] = []
      const rustCommitIds: Blake3Seal[] = []
      for (let i = 1; i <= 2; i += 1) {
        const wsDir = makeTempDir(`t04-rs-client-${i}-`)
        expect((await runRustCli(['init', '--workspace', wsDir, '--json'])).exitCode).toBe(0)
        expect(
          (
            await runRustCli(
              [
                'remote',
                'add',
                '--workspace',
                wsDir,
                '--name',
                'origin',
                '--kind',
                'http',
                '--endpoint',
                server.url,
                '--sync-mode',
                'manual',
                '--auth-env',
                'VAULT_TOKEN',
                '--json',
              ],
              { VAULT_TOKEN: token },
            )
          ).exitCode,
        ).toBe(0)
        const pullRes = await runRustCli(
          ['pull', '--workspace', wsDir, '--remote', 'origin', '--branch', 'main', '--json'],
          { VAULT_TOKEN: token },
        )
        expect(pullRes.exitCode).toBe(0)
        writeFileSync(
          join(wsDir, 'shared.md'),
          `# Shared Spec\n\n## Status\n\nDiverged update from Rust CLI client #${i}.\n`,
          'utf8',
        )
        const commitRes = await runRustCli(
          [
            'commit',
            '--workspace',
            wsDir,
            '--message',
            `Rust CLI client #${i} race commit`,
            '--created-at',
            `2026-12-10T12:02:0${i}.000Z`,
            '--json',
          ],
          { VAULT_TOKEN: token },
        )
        expect(commitRes.exitCode).toBe(0)
        const parsedCommit = JSON.parse(commitRes.stdout) as { ok: boolean; commitId: Blake3Seal }
        expect(parsedCommit.ok).toBe(true)
        rustWsDirs.push(wsDir)
        rustCommitIds.push(parsedCommit.commitId)
      }

      // 4. Fire all 5 clients concurrently against the same heads/main ref (Promise.all)
      interface RaceResult {
        readonly client: string
        readonly commitId: Blake3Seal
        readonly status: string
        readonly exitCode: number
        readonly detail?: string
      }

      const racePromises: Array<Promise<RaceResult>> = [
        ...tsManagers.map(async (mgr, idx) => {
          const outcome = await mgr.push({ remote: 'origin', branch: 'main' })
          return {
            client: `ts-${idx + 1}`,
            commitId: tsCommitIds[idx]!,
            status: outcome.status,
            exitCode: outcome.status === 'synced' ? 0 : 1,
            detail: outcome.detail,
          }
        }),
        ...rustWsDirs.map(async (wsDir, idx) => {
          const res = await runRustCli(
            ['push', '--workspace', wsDir, '--remote', 'origin', '--branch', 'main', '--json'],
            { VAULT_TOKEN: token },
          )
          const parsed = JSON.parse(res.stdout) as {
            ok: boolean
            outcome: { status: string; detail?: string }
          }
          return {
            client: `rust-${idx + 1}`,
            commitId: rustCommitIds[idx]!,
            status: parsed.outcome.status,
            exitCode: res.exitCode,
            detail: parsed.outcome.detail,
          }
        }),
      ]

      const raceResults = await Promise.all(racePromises)
      const winners = raceResults.filter((r) => r.status === 'synced')
      const losers = raceResults.filter((r) => r.status === 'conflict')

      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(4)
      for (const loser of losers) {
        expect(loser.exitCode).toBe(1)
        expect(loser.detail ?? '').toContain('CONFLICT_DIVERGED_REF')
      }

      const winner = winners[0]!
      const remoteRefRes = await fetch(`${server.url}/v1/vault/refs/${encodeURIComponent('heads/main')}`, {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(remoteRefRes.status).toBe(200)
      const remoteRef = (await remoteRefRes.json()) as { commitId: Blake3Seal }
      expect(remoteRef.commitId).toBe(winner.commitId)

      // 5. Also verify direct lock-step 5-way simultaneous POST /v1/vault/refs/heads/main CAS contention
      //    returns strictly 1x HTTP 200 and 4x HTTP 409 CAS_MISMATCH on the authenticated Rust axum server.
      const transport = new HttpSpecVaultRemoteTransport({
        remoteName: 'origin',
        endpoint: server.url,
        authToken: token,
      })
      const wave2CommitIds: Blake3Seal[] = []
      for (let i = 0; i < 3; i += 1) {
        const wsDir = makeTempDir(`t04-wave2-ts-${i + 1}-`)
        const wMgr = await initSpecVault({ workspaceDir: wsDir })
        openManagers.push(wMgr)
        await wMgr.addRemote({
          name: 'origin',
          kind: 'http',
          endpoint: server.url,
          syncMode: 'manual',
          authEnvVar: 'VAULT_TOKEN',
        })
        await wMgr.pull({ remote: 'origin', branch: 'main' })
        writeFileSync(join(wsDir, 'shared.md'), `# Wave 2\n\nTS contender ${i + 1}\n`, 'utf8')
        const c = await wMgr.commitWorkspace({
          message: `Wave2 TS ${i + 1}`,
          createdAt: `2026-12-10T12:10:0${i + 1}.000Z`,
        })
        for (const f of c.commit.files) {
          const bytes = await wMgr.store.getBlob(f.digest)
          if (bytes) await transport.putBlob(f.digest, bytes)
        }
        await transport.putCommit(c.commit)
        wave2CommitIds.push(c.commit.commitId)
      }
      for (let i = 0; i < 2; i += 1) {
        const wsDir = makeTempDir(`t04-wave2-rs-${i + 1}-`)
        expect((await runRustCli(['init', '--workspace', wsDir, '--json'])).exitCode).toBe(0)
        expect(
          (
            await runRustCli(
              [
                'remote',
                'add',
                '--workspace',
                wsDir,
                '--name',
                'origin',
                '--kind',
                'http',
                '--endpoint',
                server.url,
                '--sync-mode',
                'manual',
                '--auth-env',
                'VAULT_TOKEN',
                '--json',
              ],
              { VAULT_TOKEN: token },
            )
          ).exitCode,
        ).toBe(0)
        expect(
          (
            await runRustCli(
              ['pull', '--workspace', wsDir, '--remote', 'origin', '--branch', 'main', '--json'],
              { VAULT_TOKEN: token },
            )
          ).exitCode,
        ).toBe(0)
        writeFileSync(join(wsDir, 'shared.md'), `# Wave 2\n\nRust contender ${i + 1}\n`, 'utf8')
        const cRes = await runRustCli(
          [
            'commit',
            '--workspace',
            wsDir,
            '--message',
            `Wave2 Rust ${i + 1}`,
            '--created-at',
            `2026-12-10T12:11:0${i + 1}.000Z`,
            '--json',
          ],
          { VAULT_TOKEN: token },
        )
        expect(cRes.exitCode).toBe(0)
        const cId = (JSON.parse(cRes.stdout) as { commitId: Blake3Seal }).commitId
        // Pre-upload blobs + commit from Rust local store via TS openSpecVault
        const opened = await openSpecVault({ workspaceDir: wsDir })
        openManagers.push(opened)
        const commitRec = (await opened.store.getCommit(cId))!
        for (const f of commitRec.files) {
          const bytes = await opened.store.getBlob(f.digest)
          if (bytes) await transport.putBlob(f.digest, bytes)
        }
        await transport.putCommit(commitRec)
        wave2CommitIds.push(cId)
      }

      expect(wave2CommitIds).toHaveLength(5)

      const casResponses = await Promise.all(
        wave2CommitIds.map(async (commitId) => {
          const res = await fetch(
            `${server.url}/v1/vault/refs/${encodeURIComponent('heads/main')}`,
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                kind: 'branch',
                commitId,
                expectedCommitId: winner.commitId,
              }),
            },
          )
          const body = (await res.json()) as VaultCasRefResult
          return { status: res.status, commitId, body }
        }),
      )

      const casWinners = casResponses.filter((r) => r.status === 200)
      const casConflicts = casResponses.filter((r) => r.status === 409)
      expect(casWinners).toHaveLength(1)
      expect(casConflicts).toHaveLength(4)
      expect(casWinners[0]!.body.ok).toBe(true)
      expect(casWinners[0]!.body.previousCommitId).toBe(winner.commitId)
      for (const conflict of casConflicts) {
        expect(conflict.body.ok).toBe(false)
        expect(conflict.body.errorCode).toBe('CAS_MISMATCH')
        expect(conflict.body.previousCommitId).toBe(casWinners[0]!.commitId)
      }

      // Remote vault integrity must remain completely clean after contention
      const remoteVerify = await runRustCli(['verify', '--workspace', remoteWsDir, '--json'])
      expect(remoteVerify.exitCode).toBe(0)
      const remoteVerifyJson = JSON.parse(remoteVerify.stdout) as { ok: boolean; issues: unknown[] }
      expect(remoteVerifyJson.ok).toBe(true)
      expect(remoteVerifyJson.issues).toEqual([])
      expect(baseCommitId).toMatch(/^b3:[0-9a-f]{64}$/)
    },
    30_000,
  )

  it(
    'accumulates deferred-offline commits during Rust server downtime and converges cleanly via vault sync after restart',
    async () => {
      const token = `offline-recovery-token-${Date.now()}`
      process.env.VAULT_TOKEN = token

      const remoteWsDir = makeTempDir('t04-offline-remote-')
      expect((await runRustCli(['init', '--workspace', remoteWsDir, '--json'])).exitCode).toBe(0)

      // Boot Rust server #1 on ephemeral port 0 with VAULT_TOKEN
      const server1 = await spawnAuthenticatedRustServer({
        vaultDir: join(remoteWsDir, '.spec-vault'),
        authEnvName: 'VAULT_TOKEN',
        authToken: token,
      })

      // TS client workspace configured with push-on-commit
      const tsClientDir = makeTempDir('t04-offline-ts-')
      writeFileSync(join(tsClientDir, 'spec.md'), '# Spec v1\n\n## Core\n\nOnline baseline.\n', 'utf8')
      const tsVault = await initSpecVault({ workspaceDir: tsClientDir })
      openManagers.push(tsVault)
      await tsVault.addRemote({
        name: 'origin',
        kind: 'http',
        endpoint: server1.url,
        syncMode: 'push-on-commit',
        authEnvVar: 'VAULT_TOKEN',
      })

      // Rust CLI client workspace configured with push-on-commit on a separate branch (`rust-offline`)
      const rsClientDir = makeTempDir('t04-offline-rs-')
      writeFileSync(join(rsClientDir, 'rust-doc.md'), '# Rust Doc v1\n\n## Intro\n\nOnline v1.\n', 'utf8')
      expect(
        (await runRustCli(['init', '--workspace', rsClientDir, '--branch', 'rust-offline', '--json']))
          .exitCode,
      ).toBe(0)
      expect(
        (
          await runRustCli(
            [
              'remote',
              'add',
              '--workspace',
              rsClientDir,
              '--name',
              'origin',
              '--kind',
              'http',
              '--endpoint',
              server1.url,
              '--sync-mode',
              'push-on-commit',
              '--auth-env',
              'VAULT_TOKEN',
              '--json',
            ],
            { VAULT_TOKEN: token },
          )
        ).exitCode,
      ).toBe(0)

      // Online baseline commits sync immediately
      const tsC1 = await tsVault.commitWorkspace({
        message: 'TS online v1',
        createdAt: '2026-12-10T13:00:00.000Z',
      })
      expect(tsC1.remoteOutcomes[0]?.status).toBe('synced')

      const rsC1Res = await runRustCli(
        ['commit', '--workspace', rsClientDir, '--message', 'Rust online v1', '--json'],
        { VAULT_TOKEN: token },
      )
      expect(rsC1Res.exitCode).toBe(0)
      const rsC1 = JSON.parse(rsC1Res.stdout) as {
        commitId: Blake3Seal
        remoteOutcomes: Array<{ status: string }>
      }
      expect(rsC1.remoteOutcomes[0]?.status).toBe('synced')

      // Shut down Rust server completely and wait for process exit
      await stopChildProcess(server1.proc)

      // Accumulate 2 offline commits in TS client -> both must be deferred-offline
      writeFileSync(
        join(tsClientDir, 'spec.md'),
        '# Spec v2\n\n## Core\n\nOffline mutation #1.\n',
        'utf8',
      )
      const tsC2 = await tsVault.commitWorkspace({
        message: 'TS offline commit 2',
        createdAt: '2026-12-10T13:01:00.000Z',
      })
      expect(tsC2.remoteOutcomes[0]?.status).toBe('deferred-offline')
      expect(tsC2.remoteOutcomes[0]?.uploadedCommits).toBe(0)

      mkdirSync(join(tsClientDir, 'docs'), { recursive: true })
      writeFileSync(
        join(tsClientDir, 'docs/offline-note.md'),
        '# Offline Note\n\n## Details\n\nOffline mutation #2.\n',
        'utf8',
      )
      const tsC3 = await tsVault.commitWorkspace({
        message: 'TS offline commit 3',
        createdAt: '2026-12-10T13:02:00.000Z',
      })
      expect(tsC3.remoteOutcomes[0]?.status).toBe('deferred-offline')
      expect(tsC3.remoteOutcomes[0]?.uploadedCommits).toBe(0)

      // Also accumulate 2 offline commits in Rust CLI client -> deferred-offline
      writeFileSync(
        join(rsClientDir, 'rust-doc.md'),
        '# Rust Doc v2\n\n## Intro\n\nRust offline #1.\n',
        'utf8',
      )
      const rsC2Res = await runRustCli(
        ['commit', '--workspace', rsClientDir, '--message', 'Rust offline 2', '--json'],
        { VAULT_TOKEN: token },
      )
      expect(rsC2Res.exitCode).toBe(0)
      const rsC2 = JSON.parse(rsC2Res.stdout) as { remoteOutcomes: Array<{ status: string }> }
      expect(rsC2.remoteOutcomes[0]?.status).toBe('deferred-offline')

      writeFileSync(
        join(rsClientDir, 'rust-doc.md'),
        '# Rust Doc v3\n\n## Intro\n\nRust offline #2.\n',
        'utf8',
      )
      const rsC3Res = await runRustCli(
        ['commit', '--workspace', rsClientDir, '--message', 'Rust offline 3', '--json'],
        { VAULT_TOKEN: token },
      )
      expect(rsC3Res.exitCode).toBe(0)
      const rsC3 = JSON.parse(rsC3Res.stdout) as {
        commitId: Blake3Seal
        remoteOutcomes: Array<{ status: string }>
      }
      expect(rsC3.remoteOutcomes[0]?.status).toBe('deferred-offline')

      // Restart Rust server on the EXACT SAME remote .spec-vault with ephemeral port 0
      const server2 = await spawnAuthenticatedRustServer({
        vaultDir: join(remoteWsDir, '.spec-vault'),
        authEnvName: 'VAULT_TOKEN',
        authToken: token,
      })
      const healthAfterRestart = await fetch(`${server2.url}/v1/vault/health`, {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(healthAfterRestart.status).toBe(200)

      // Point clients to restarted ephemeral endpoint and execute vault sync
      await tsVault.addRemote({
        name: 'origin',
        kind: 'http',
        endpoint: server2.url,
        syncMode: 'push-on-commit',
        authEnvVar: 'VAULT_TOKEN',
      })
      const tsSync = await tsVault.sync({ remote: 'origin', branch: 'main' })
      expect(tsSync.status).toBe('synced')
      expect(tsSync.uploadedCommits).toBe(2)
      expect(tsSync.localCommitId).toBe(tsC3.commit.commitId)
      expect(tsSync.remoteCommitId).toBe(tsC3.commit.commitId)

      expect(
        (
          await runRustCli(
            [
              'remote',
              'add',
              '--workspace',
              rsClientDir,
              '--name',
              'origin',
              '--kind',
              'http',
              '--endpoint',
              server2.url,
              '--sync-mode',
              'push-on-commit',
              '--auth-env',
              'VAULT_TOKEN',
              '--json',
            ],
            { VAULT_TOKEN: token },
          )
        ).exitCode,
      ).toBe(0)
      const rsSyncRes = await runRustCli(
        ['sync', '--workspace', rsClientDir, '--remote', 'origin', '--branch', 'rust-offline', '--json'],
        { VAULT_TOKEN: token },
      )
      expect(rsSyncRes.exitCode).toBe(0)
      const rsSync = JSON.parse(rsSyncRes.stdout) as {
        ok: boolean
        outcome: { status: string; uploadedCommits: number; remoteCommitId: Blake3Seal }
      }
      expect(rsSync.ok).toBe(true)
      expect(rsSync.outcome.status).toBe('synced')
      expect(rsSync.outcome.uploadedCommits).toBe(2)
      expect(rsSync.outcome.remoteCommitId).toBe(rsC3.commitId)

      // Verify integrity on BOTH client and server (using BOTH TS & Rust verifiers)
      const tsClientVerify = await tsVault.verifyIntegrity()
      expect(tsClientVerify.ok).toBe(true)
      expect(tsClientVerify.checkedCommits).toBe(3)
      expect(tsClientVerify.issues).toEqual([])

      const rsClientVerify = await runRustCli(['verify', '--workspace', rsClientDir, '--json'])
      expect(rsClientVerify.exitCode).toBe(0)
      expect((JSON.parse(rsClientVerify.stdout) as { ok: boolean }).ok).toBe(true)

      const remoteRustVerify = await runRustCli(['verify', '--workspace', remoteWsDir, '--json'])
      expect(remoteRustVerify.exitCode).toBe(0)
      const remoteRustVerifyJson = JSON.parse(remoteRustVerify.stdout) as {
        ok: boolean
        checkedCommits: number
        issues: unknown[]
      }
      expect(remoteRustVerifyJson.ok).toBe(true)
      expect(remoteRustVerifyJson.checkedCommits).toBe(6)
      expect(remoteRustVerifyJson.issues).toEqual([])

      const remoteTsVault = await openSpecVault({ workspaceDir: remoteWsDir })
      openManagers.push(remoteTsVault)
      const remoteTsVerify = await remoteTsVault.verifyIntegrity()
      expect(remoteTsVerify.ok).toBe(true)
      expect(remoteTsVerify.checkedCommits).toBe(6)
      expect(remoteTsVerify.issues).toEqual([])
    },
    30_000,
  )

  it(
    'packs zstd snapshot and restores into fresh spec-vault init directory with bit-exact treeDigest parity',
    async () => {
      const srcDir = makeTempDir('t04-pack-src-')
      mkdirSync(join(srcDir, 'docs/nested'), { recursive: true })
      mkdirSync(join(srcDir, 'config'), { recursive: true })

      writeFileSync(
        join(srcDir, 'docs/overview.md'),
        [
          '# 팩파일 복원 무결성 테스트',
          '',
          '## 섹션 Alpha',
          '',
          '한글 CRLF 정규화 및 BLAKE3 treeDigest 비트 일치를 검증합니다.',
          '',
        ].join('\r\n'),
        'utf8',
      )
      writeFileSync(
        join(srcDir, 'docs/nested/detail.md'),
        '# Nested Doc\n\n## Constraints\n\n- Zero drift\n- Bit-exact digest\n',
        'utf8',
      )
      writeFileSync(
        join(srcDir, 'config/meta.json'),
        JSON.stringify({ domain: 'pack-parity', version: '1.0.0' }, null, 2) + '\n',
        'utf8',
      )

      // Commit via TS so we verify cross-language commit -> Rust pack -> Rust init -> Rust unpack -> TS+Rust scan
      const srcVault = await initSpecVault({ workspaceDir: srcDir })
      openManagers.push(srcVault)
      const c1 = await srcVault.commitWorkspace({
        message: 'Pack baseline v1',
        createdAt: '2026-12-10T14:00:00.000Z',
      })
      writeFileSync(
        join(srcDir, 'docs/nested/detail.md'),
        '# Nested Doc\n\n## Constraints\n\n- Zero drift\n- Bit-exact digest\n- Snapshot v2\n',
        'utf8',
      )
      const c2 = await srcVault.commitWorkspace({
        message: 'Pack snapshot v2',
        createdAt: '2026-12-10T14:01:00.000Z',
      })
      const expectedTreeDigest = c2.commit.treeDigest
      const expectedCommitId = c2.commit.commitId

      const tsOrigScan = scanWorkspace({ workspaceDir: srcDir, noCache: true })
      expect(tsOrigScan.manifest.treeDigest).toBe(expectedTreeDigest)

      // 1. Export zstd packfile with Rust CLI
      const packPath = join(makeTempDir('t04-pack-archive-'), 'vault-backup.svpack.zst')
      const packRes = await runRustCli([
        'pack',
        '--workspace',
        srcDir,
        '--out',
        packPath,
        '--json',
      ])
      expect(packRes.exitCode).toBe(0)
      const packJson = JSON.parse(packRes.stdout) as {
        ok: boolean
        pack: { commits: number; blobs: number; compressedBytes: number }
      }
      expect(packJson.ok).toBe(true)
      expect(packJson.pack.commits).toBe(2)
      expect(packJson.pack.compressedBytes).toBeGreaterThan(0)

      // 2. Confirm unpack without prior init fails closed (documented operational invariant)
      const uninitDir = makeTempDir('t04-pack-uninit-')
      const uninitUnpack = await runRustCli([
        'unpack',
        '--workspace',
        uninitDir,
        '--input',
        packPath,
        '--json',
      ])
      expect(uninitUnpack.exitCode).not.toBe(0)

      // 3. Fresh directory -> spec-vault init -> spec-vault unpack -> spec-vault restore HEAD
      const restoreDir = makeTempDir('t04-pack-restore-')
      const initRes = await runRustCli(['init', '--workspace', restoreDir, '--json'])
      expect(initRes.exitCode).toBe(0)

      const unpackRes = await runRustCli([
        'unpack',
        '--workspace',
        restoreDir,
        '--input',
        packPath,
        '--json',
      ])
      expect(unpackRes.exitCode).toBe(0)
      const unpackJson = JSON.parse(unpackRes.stdout) as {
        ok: boolean
        unpack: { importedCommits: number; importedBlobs: number; updatedRefs: number }
      }
      expect(unpackJson.ok).toBe(true)
      expect(unpackJson.unpack.importedCommits).toBe(2)
      expect(unpackJson.unpack.importedBlobs).toBeGreaterThanOrEqual(4)
      expect(unpackJson.unpack.updatedRefs).toBeGreaterThanOrEqual(1)

      // Check unpacked commit log treeDigest bit-exact match
      const logRes = await runRustCli(['log', '--workspace', restoreDir, '--json'])
      expect(logRes.exitCode).toBe(0)
      const logJson = JSON.parse(logRes.stdout) as {
        ok: boolean
        commits: Array<{ commitId: string; treeDigest: string }>
      }
      expect(logJson.commits[0]?.commitId).toBe(expectedCommitId)
      expect(logJson.commits[0]?.treeDigest).toBe(expectedTreeDigest)
      expect(logJson.commits[1]?.commitId).toBe(c1.commit.commitId)
      expect(logJson.commits[1]?.treeDigest).toBe(c1.commit.treeDigest)

      // Restore working tree files and compare both Rust & TS scanned treeDigest bit-for-bit
      const restoreRes = await runRustCli([
        'restore',
        '--workspace',
        restoreDir,
        '--ref',
        'HEAD',
        '--json',
      ])
      expect(restoreRes.exitCode).toBe(0)

      const rustRestoredScanRes = await runRustCli([
        'scan',
        '--workspace',
        restoreDir,
        '--no-cache',
        '--json',
      ])
      expect(rustRestoredScanRes.exitCode).toBe(0)
      const rustRestoredScan = JSON.parse(rustRestoredScanRes.stdout) as {
        ok: boolean
        manifest: { treeDigest: string }
      }
      expect(rustRestoredScan.manifest.treeDigest).toBe(expectedTreeDigest)

      const tsRestoredScan = scanWorkspace({ workspaceDir: restoreDir, noCache: true })
      expect(tsRestoredScan.manifest.treeDigest).toBe(expectedTreeDigest)
      expect(readFileSync(join(restoreDir, 'docs/nested/detail.md'), 'utf8')).toContain(
        'Snapshot v2',
      )

      // Verify restored vault with both Rust CLI and TS manager
      const rustVerify = await runRustCli(['verify', '--workspace', restoreDir, '--json'])
      expect(rustVerify.exitCode).toBe(0)
      expect((JSON.parse(rustVerify.stdout) as { ok: boolean }).ok).toBe(true)

      const restoredTsVault = await openSpecVault({ workspaceDir: restoreDir })
      openManagers.push(restoredTsVault)
      const tsVerify = await restoredTsVault.verifyIntegrity()
      expect(tsVerify.ok).toBe(true)
      expect(tsVerify.checkedCommits).toBe(2)
      expect(tsVerify.issues).toEqual([])
    },
    30_000,
  )
})
