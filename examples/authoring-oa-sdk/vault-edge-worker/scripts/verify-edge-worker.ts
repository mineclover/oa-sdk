#!/usr/bin/env node
/**
 * End-to-End Verifier for `oa-sdk-spec-vault-edge` Cloudflare Worker (`spec-vault-sync/v1`).
 *
 * Modes:
 *   - `--local`: Spawns `wrangler dev --local --port 0` against local DO SQLite + R2 (zero nodejs_compat).
 *   - `--url <https://...> [--auth-env VAULT_TOKEN] [--vault-key <key>]`: Verifies a deployed production Worker.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  HttpSpecVaultRemoteTransport,
  initSpecVault,
  SPEC_VAULT_SYNC_PROTOCOL,
  type VaultCasRefResult,
} from '../../../../packages/authoring-kit/dist/vault/index.js'
import { issueSignedAuthToken } from '../../../../packages/authoring-kit/dist/auth/index.js'

const WORKER_DIR = resolve(import.meta.dirname, '..')

function getFlag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name)
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1]
  const eq = argv.find((a) => a.startsWith(`${name}=`))
  return eq ? eq.slice(name.length + 1) : undefined
}

async function stopProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => {
      proc.kill('SIGKILL')
    }, 3_000)
    proc.once('exit', () => {
      clearTimeout(timer)
      resolveExit()
    })
    proc.kill('SIGTERM')
  })
}

async function startLocalWrangler(
  authToken: string,
  signingSecret: string,
): Promise<{
  readonly url: string
  readonly close: () => Promise<void>
}> {
  const persistDir = mkdtempSync(join(tmpdir(), 'vault-edge-worker-persist-'))
  const proc = spawn(
    'wrangler',
    [
      'dev',
      '--local',
      '--ip',
      '127.0.0.1',
      '--port',
      '0',
      '--persist-to',
      persistDir,
      '--var',
      `VAULT_TOKEN:${authToken}`,
      '--var',
      `VAULT_SIGNING_SECRET:${signingSecret}`,
    ],
    {
      cwd: WORKER_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: 'false',
        CI: 'true',
      },
    },
  )

  let url: string
  try {
    url = await new Promise<string>((resolveUrl, rejectUrl) => {
      let output = ''
      const timer = setTimeout(() => {
        rejectUrl(new Error(`wrangler dev timed out after 25s:\n${output}`))
      }, 25_000)
      const onData = (chunk: Buffer | string) => {
        output += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        const m = /Ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)
        if (m?.[1]) {
          clearTimeout(timer)
          resolveUrl(m[1])
        }
      }
      proc.stdout.on('data', onData)
      proc.stderr.on('data', onData)
      proc.once('exit', (code, sig) => {
        clearTimeout(timer)
        rejectUrl(new Error(`wrangler dev exited early (${code}, ${sig}):\n${output}`))
      })
    })
  } catch (err) {
    await stopProcess(proc)
    rmSync(persistDir, { recursive: true, force: true })
    throw err
  }

  return {
    url,
    close: async () => {
      await stopProcess(proc)
      rmSync(persistDir, { recursive: true, force: true })
    },
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const localMode = argv.includes('--local')
  const authEnvName = getFlag(argv, '--auth-env') ?? 'VAULT_TOKEN'
  const vaultKey = getFlag(argv, '--vault-key') ?? `verify-${Date.now()}`

  let targetUrl = getFlag(argv, '--url')
  let authToken = process.env[authEnvName]
  let signingSecret = process.env.VAULT_SIGNING_SECRET
  let cleanupServer: (() => Promise<void>) | undefined

  if (localMode) {
    authToken = authToken || `local-edge-secret-${Date.now()}`
    signingSecret = signingSecret || `local-edge-hmac-secret-${Date.now()}`
    const local = await startLocalWrangler(authToken, signingSecret)
    targetUrl = local.url
    cleanupServer = local.close
  }

  if (!targetUrl) {
    throw new Error('Specify --local or --url <https://worker-url> to run verification.')
  }

  const tempWorkRoot = mkdtempSync(join(tmpdir(), 'vault-edge-client-'))
  try {
    const authHeaders: Record<string, string> = {
      'x-vault-key': vaultKey,
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
    }

    // 1. Auth guard (401 without token when token configured) + 200 health
    if (authToken) {
      const unauth = await fetch(`${targetUrl}/v1/vault/health`, {
        headers: { 'x-vault-key': vaultKey },
      })
      if (unauth.status !== 401) {
        throw new Error(`Expected 401 on unauthenticated /v1/vault/health, got ${unauth.status}`)
      }
    }

    const healthRes = await fetch(`${targetUrl}/v1/vault/health`, { headers: authHeaders })
    if (healthRes.status !== 200) {
      throw new Error(`Expected 200 on /v1/vault/health, got ${healthRes.status}`)
    }
    const health = (await healthRes.json()) as { ok: boolean; protocol: string; refs: number }
    if (!health.ok || health.protocol !== SPEC_VAULT_SYNC_PROTOCOL) {
      throw new Error(`Unexpected health payload: ${JSON.stringify(health)}`)
    }

    // 1b. When VAULT_SIGNING_SECRET is active, verify oa1.* HMAC-SHA256 scoped + tenant-bound token on the Edge Worker!
    if (signingSecret) {
      const scopedReadToken = await issueSignedAuthToken(
        {
          sub: 'edge:tenant-reader',
          scopes: ['vault:health', 'vault:read'],
          surfaces: ['vault'],
          tenants: [vaultKey],
          vault: { allowVaultKeys: [vaultKey], operations: ['health', 'read'] },
          kid: 'default',
          ttlSec: 300,
        },
        signingSecret,
      )
      const scopedHealth = await fetch(`${targetUrl}/v1/vault/health`, {
        headers: {
          'x-vault-key': vaultKey,
          authorization: `Bearer ${scopedReadToken}`,
        },
      })
      if (scopedHealth.status !== 200) {
        throw new Error(`Expected 200 for scoped oa1.* token on matching tenant, got ${scopedHealth.status}`)
      }
      const wrongTenantRes = await fetch(`${targetUrl}/v1/vault/health`, {
        headers: {
          'x-vault-key': `${vaultKey}-other`,
          authorization: `Bearer ${scopedReadToken}`,
        },
      })
      if (wrongTenantRes.status !== 403) {
        throw new Error(`Expected 403 for scoped oa1.* token on different tenant, got ${wrongTenantRes.status}`)
      }
      const writeDeniedRes = await fetch(`${targetUrl}/v1/vault/objects/b3:${'0'.repeat(64)}`, {
        method: 'PUT',
        headers: {
          'x-vault-key': vaultKey,
          authorization: `Bearer ${scopedReadToken}`,
        },
        body: new Uint8Array([1, 2, 3]),
      })
      if (writeDeniedRes.status !== 403) {
        throw new Error(`Expected 403 for read-only oa1.* token on PUT blob, got ${writeDeniedRes.status}`)
      }
    }

    // 2. Full SpecVault client push -> CAS 409 check -> fresh clone pull -> treeDigest parity
    const wsA = join(tempWorkRoot, 'ws-a')
    const wsB = join(tempWorkRoot, 'ws-b')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })
    writeFileSync(join(wsA, 'spec.md'), '# Edge Sync Spec\n\nVerified on Cloudflare Workers.\n', 'utf8')

    const tenantFetch: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers)
      headers.set('x-vault-key', vaultKey)
      return fetch(input, { ...init, headers })
    }

    const vaultA = await initSpecVault({ workspaceDir: wsA })
    const vaultB = await initSpecVault({ workspaceDir: wsB })
    try {
      await vaultA.addRemote({
        name: 'edge',
        kind: 'http',
        endpoint: targetUrl,
        syncMode: 'push-on-commit',
      })
      vaultA.registerTransport(
        new HttpSpecVaultRemoteTransport({
          remoteName: 'edge',
          endpoint: targetUrl,
          ...(authToken ? { authToken } : {}),
          fetchImpl: tenantFetch,
        }),
      )

      await vaultB.addRemote({
        name: 'edge',
        kind: 'http',
        endpoint: targetUrl,
        syncMode: 'manual',
      })
      vaultB.registerTransport(
        new HttpSpecVaultRemoteTransport({
          remoteName: 'edge',
          endpoint: targetUrl,
          ...(authToken ? { authToken } : {}),
          fetchImpl: tenantFetch,
        }),
      )

      const pushCommit = await vaultA.commitWorkspace({
        message: 'Initial edge commit',
      })
      if (pushCommit.remoteOutcomes[0]?.status !== 'synced') {
        throw new Error(`Expected initial push to succeed: ${JSON.stringify(pushCommit.remoteOutcomes)}`)
      }

      // 3. Verify Optimistic CAS 409 conflict on stale expectedCommitId: null
      const casRes = await fetch(`${targetUrl}/v1/vault/refs/${encodeURIComponent('heads/main')}`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'branch',
          commitId: pushCommit.commit.commitId,
          expectedCommitId: null,
        }),
      })
      if (casRes.status !== 409) {
        throw new Error(`Expected 409 CAS_MISMATCH on stale ref update, got ${casRes.status}`)
      }
      const casBody = (await casRes.json()) as VaultCasRefResult
      if (casBody.errorCode !== 'CAS_MISMATCH') {
        throw new Error(`Expected CAS_MISMATCH errorCode, got ${JSON.stringify(casBody)}`)
      }

      // 4. Verify fresh client pull reproduces exact commit & file contents
      const pullB = await vaultB.pull({ remote: 'edge', branch: 'main' })
      if (pullB.status !== 'fast-forwarded' || pullB.remoteCommitId !== pushCommit.commit.commitId) {
        throw new Error(`Pull parity mismatch: ${JSON.stringify(pullB)}`)
      }
      if (!readFileSync(join(wsB, 'spec.md'), 'utf8').includes('Verified on Cloudflare Workers.')) {
        throw new Error('Pulled workspace file content mismatch')
      }
      const verifyB = await vaultB.verifyIntegrity()
      if (!verifyB.ok || verifyB.issues.length > 0) {
        throw new Error(`Pulled vault failed verifyIntegrity: ${JSON.stringify(verifyB)}`)
      }

      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: localMode ? 'local-workerd' : 'remote',
            url: targetUrl,
            vaultKey,
            protocol: health.protocol,
            commitId: pushCommit.commit.commitId,
            cas409Verified: true,
            pullIntegrityOk: true,
          },
          null,
          2,
        ),
      )
    } finally {
      await vaultA.close()
      await vaultB.close()
    }
  } finally {
    rmSync(tempWorkRoot, { recursive: true, force: true })
    if (cleanupServer) {
      await cleanupServer()
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err))
  process.exitCode = 1
})
