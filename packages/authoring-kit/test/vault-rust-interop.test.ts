import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { inspectAuthoringSpecIr } from '../src/compiler/index.js'
import {
  createSpecVaultNodeServer,
  diffAuthoringSpecIr,
  InMemorySpecVaultStore,
  initSpecVault,
  openSpecVault,
  type SpecVaultManager,
  type SpecVaultNodeServerHandle,
} from '../src/vault/index.js'

const PKG_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(PKG_ROOT, '../..')
const RUST_MANIFEST = join(REPO_ROOT, 'crates/spec-vault-rs/Cargo.toml')
const RUST_BIN = join(REPO_ROOT, 'crates/spec-vault-rs/target/debug/spec-vault')

const execFileAsync = promisify(execFile)

function ensureRustBinary(): string {
  if (!existsSync(RUST_BIN)) {
    execFileSync('cargo', ['build', '--manifest-path', RUST_MANIFEST], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    })
  }
  return RUST_BIN
}

const tempRoots: string[] = []
const openManagers: SpecVaultManager[] = []
const openServers: SpecVaultNodeServerHandle[] = []
const childProcs: ChildProcess[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterEach(async () => {
  while (childProcs.length > 0) {
    const proc = childProcs.pop()!
    if (!proc.killed) {
      proc.kill('SIGTERM')
    }
  }
  while (openManagers.length > 0) {
    await openManagers.pop()!.close()
  }
  while (openServers.length > 0) {
    await openServers.pop()!.close()
  }
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

async function spawnRustServer(vaultDir: string): Promise<{ url: string; proc: ChildProcess }> {
  const bin = ensureRustBinary()
  const proc = spawn(
    bin,
    ['serve', '--vault-dir', vaultDir, '--host', '127.0.0.1', '--port', '0', '--json'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  childProcs.push(proc)

  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    let buffer = ''
    let stderrBuf = ''
    const timer = setTimeout(() => {
      rejectUrl(new Error(`Timed out waiting for spec-vault serve startup. stderr=${stderrBuf}`))
    }, 10_000)

    proc.stdout?.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const nl = buffer.indexOf('\n')
      if (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        clearTimeout(timer)
        try {
          const parsed = JSON.parse(line) as { url?: string }
          if (parsed.url) {
            resolveUrl(parsed.url)
          } else {
            rejectUrl(new Error(`Missing url in startup line: ${line}`))
          }
        } catch (err) {
          rejectUrl(err)
        }
      }
    })
    proc.stderr?.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8')
    })
    proc.once('exit', (code) => {
      clearTimeout(timer)
      rejectUrl(new Error(`spec-vault serve exited early (${code}). stderr=${stderrBuf}`))
    })
  })

  return { url, proc }
}

describe('Cross-Language TS (@oa-sdk/authoring-kit/vault) <-> Rust (spec-vault-rs) Interop', () => {
  it('shares on-disk SQLite + BLAKE3 CAS with 100% bit-exact BLAKE3 & RapidHash V3 Korean/Unicode hash parity', async () => {
    const bin = ensureRustBinary()
    const wsDir = makeTempDir('interop-disk-')
    const docPath = join(wsDir, 'korean-unicode.md')

    // Deliberately include CRLF + NFD Korean + trailing whitespace + multi-paragraph >112B body to stress-test rapidHashV3 & NFC normalization
    const longKoreanBody =
      '한글과 English 혼합 본문입니다. '.repeat(6) + '끝줄 공백 테스트   \r\n'
    const mdContent = [
      '# 통합 문서 개요',
      '',
      'TS와 Rust 양쪽에서 동일한 `doc_seal`과 `rh3:` 해시를 산출해야 합니다.',
      '',
      '## 핵심 설계 (Design & Integrity)',
      '',
      longKoreanBody,
      '## 추가 섹션 Alpha_01',
      '',
      '짧은 본문 123',
      '',
    ].join('\r\n')
    writeFileSync(docPath, mdContent, 'utf8')

    // 1) TypeScript commits first
    const tsVault = await initSpecVault({ workspaceDir: wsDir })
    openManagers.push(tsVault)
    const tsCommit = await tsVault.commitWorkspace({
      message: 'TS commit with Korean + CRLF',
      createdAt: '2026-12-10T10:00:00.000Z',
    })
    const tsFile = tsCommit.commit.files.find((f) => f.path === 'korean-unicode.md')!

    // 2) Rust opens the exact same .spec-vault/ and verifies bit-exact hashes + integrity
    const rustVerify = JSON.parse(
      execFileSync(bin, ['verify', '--workspace', wsDir, '--json'], { encoding: 'utf8' }),
    ) as { ok: boolean; checkedCommits: number; issues: unknown[] }
    expect(rustVerify.ok).toBe(true)
    expect(rustVerify.checkedCommits).toBe(1)
    expect(rustVerify.issues).toEqual([])

    const rustLog = JSON.parse(
      execFileSync(bin, ['log', '--workspace', wsDir, '--json'], { encoding: 'utf8' }),
    ) as {
      count: number
      commits: Array<{
        commitId: string
        files: Array<{
          path: string
          docSeal: string
          sections: Array<{ id: string; hash: string }>
        }>
      }>
    }
    expect(rustLog.count).toBe(1)
    expect(rustLog.commits[0]!.commitId).toBe(tsCommit.commit.commitId)

    // 3) Rust commits a v2 change -> TS opens and verifies bit-exact docSeal & RapidHash V3 parity!
    writeFileSync(docPath, mdContent + '\r\n## Rust Added Section\r\n\r\nAdded by Rust.\r\n', 'utf8')
    const rustCommit = JSON.parse(
      execFileSync(
        bin,
        ['commit', '--workspace', wsDir, '--message', 'Rust v2 commit', '--json'],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; commitId: string }
    expect(rustCommit.ok).toBe(true)

    const tsIntegrity = await tsVault.verifyIntegrity()
    expect(tsIntegrity.ok).toBe(true)
    expect(tsIntegrity.issues).toEqual([])

    // Also verify Rust produces identical docSeal & RapidHash V3 as TS when Rust hashes the original v1 file
    const v1RestoreOut = JSON.parse(
      execFileSync(
        bin,
        ['restore', '--workspace', wsDir, '--ref', tsCommit.commit.commitId, '--file', 'korean-unicode.md', '--json'],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean }
    expect(v1RestoreOut.ok).toBe(true)

    const rustRecommit = JSON.parse(
      execFileSync(
        bin,
        ['commit', '--workspace', wsDir, '--message', 'Rust hashes v1 md', '--json'],
        { encoding: 'utf8' },
      ),
    ) as { commitId: string }
    const rustRecRecord = await tsVault.store.getCommit(rustRecommit.commitId as `b3:${string}`)
    const rustHashedMd = rustRecRecord!.files.find((f) => f.path === 'korean-unicode.md')!
    expect(rustHashedMd.digest).toBe(tsFile.digest)
    expect(rustHashedMd.docSeal).toBe(tsFile.docSeal)
    expect(rustHashedMd.sections?.map((s) => ({ id: s.id, hash: s.hash }))).toEqual(
      tsFile.sections?.map((s) => ({ id: s.id, hash: s.hash })),
    )
  })

  it('syncs TypeScript workspaces A & B simultaneously against live Rust axum HTTP server with 409 CAS conflict guard', async () => {
    const remoteVaultDir = makeTempDir('interop-rust-srv-')
    const { url } = await spawnRustServer(remoteVaultDir)

    const wsA = makeTempDir('interop-ts-a-')
    const wsB = makeTempDir('interop-ts-b-')
    writeFileSync(join(wsA, 'shared.md'), '# Cross-Lang\n\n## Sec\n\nFrom TS A.\n', 'utf8')

    const vaultA = await initSpecVault({ workspaceDir: wsA })
    openManagers.push(vaultA)
    await vaultA.addRemote({
      name: 'rust-origin',
      kind: 'http',
      endpoint: url,
      syncMode: 'push-on-commit',
    })

    const vaultB = await initSpecVault({ workspaceDir: wsB })
    openManagers.push(vaultB)
    await vaultB.addRemote({
      name: 'rust-origin',
      kind: 'http',
      endpoint: url,
      syncMode: 'push-on-commit',
    })

    const c1 = await vaultA.commitWorkspace({
      message: 'TS A -> Rust Server C1',
      createdAt: '2026-12-10T10:10:00.000Z',
    })
    expect(c1.remoteOutcomes[0]?.status).toBe('synced')

    const pullB = await vaultB.pull({ remote: 'rust-origin', branch: 'main' })
    expect(pullB.status).toBe('fast-forwarded')
    expect(readFileSync(join(wsB, 'shared.md'), 'utf8')).toContain('From TS A.')

    writeFileSync(join(wsA, 'shared.md'), '# Cross-Lang\n\n## Sec\n\nFrom TS A v2.\n', 'utf8')
    const c2 = await vaultA.commitWorkspace({
      message: 'TS A -> Rust Server C2',
      createdAt: '2026-12-10T10:11:00.000Z',
    })
    expect(c2.remoteOutcomes[0]?.status).toBe('synced')

    // Diverged push from B must hit Rust server HTTP 409 CAS conflict
    writeFileSync(join(wsB, 'shared.md'), '# Cross-Lang\n\n## Sec\n\nDiverged TS B.\n', 'utf8')
    const c3 = await vaultB.commitWorkspace({
      message: 'TS B diverged',
      createdAt: '2026-12-10T10:12:00.000Z',
    })
    expect(c3.remoteOutcomes[0]?.status).toBe('conflict')
    expect(c3.remoteOutcomes[0]?.detail).toContain('CONFLICT_DIVERGED_REF')
  })

  it('pushes from Rust spec-vault CLI into TypeScript createSpecVaultNodeServer remote', async () => {
    const bin = ensureRustBinary()
    const tsRemoteStore = new InMemorySpecVaultStore()
    const tsServer = await createSpecVaultNodeServer(tsRemoteStore)
    openServers.push(tsServer)

    const wsRust = makeTempDir('interop-rust-client-')
    writeFileSync(join(wsRust, 'contract.md'), '# Rust Client\n\n## Body\n\nPushed to TS server.\n', 'utf8')

    execFileSync(bin, ['init', '--workspace', wsRust, '--json'], { encoding: 'utf8' })
    const commitOut = JSON.parse(
      execFileSync(bin, ['commit', '--workspace', wsRust, '--message', 'Rust commit 1', '--json'], {
        encoding: 'utf8',
      }),
    ) as { ok: boolean; commitId: string }
    execFileSync(
      bin,
      [
        'remote',
        'add',
        '--workspace',
        wsRust,
        '--name',
        'ts-origin',
        '--kind',
        'http',
        '--endpoint',
        tsServer.url,
        '--sync-mode',
        'manual',
        '--json',
      ],
      { encoding: 'utf8' },
    )
    const pushRes = await execFileAsync(
      bin,
      ['push', '--workspace', wsRust, '--remote', 'ts-origin', '--json'],
      { encoding: 'utf8' },
    )
    const pushOut = JSON.parse(pushRes.stdout) as { ok: boolean; outcome: { status: string } }
    expect(pushOut.ok).toBe(true)
    expect(pushOut.outcome.status).toBe('synced')

    const remoteMain = await tsRemoteStore.getRef('heads/main')
    expect(remoteMain?.commitId).toBe(commitOut.commitId)
    const remoteCommit = await tsRemoteStore.getCommit(commitOut.commitId as `b3:${string}`)
    expect(remoteCommit?.message).toBe('Rust commit 1')
  })

  it('computes identical IR diff in Rust from TS Stage-1 IR, packs/unpacks zstd snapshots, and answers STDIO MCP JSON-RPC', async () => {
    const bin = ensureRustBinary()
    const wsDir = makeTempDir('interop-ir-mcp-')
    mkdirSync(join(wsDir, 'tsp'), { recursive: true })
    const tspV1Path = join(wsDir, 'tsp/v1.tsp')
    const tspV2Path = join(wsDir, 'tsp/v2.tsp')

    const tspV1 = `// @md.domain id=interop name="Interop" version=1.0.0 consumerProfile=authoring
// @md.recipe id=doc-card name="Doc Card" version=1.0.0
model DocCard {
  // @md.field role=identity
  id: string;
  severity: "low" | "high";
}
`
    const tspV2 = `// @md.domain id=interop name="Interop" version=2.0.0 consumerProfile=authoring
// @md.recipe id=doc-card name="Doc Card" version=2.0.0
model DocCard {
  // @md.field role=identity
  id: string;
  severity: "low";
  notes?: string;
}
`
    writeFileSync(tspV1Path, tspV1, 'utf8')
    writeFileSync(tspV2Path, tspV2, 'utf8')

    const ir1 = (await inspectAuthoringSpecIr({ entrypoint: tspV1Path })).ir
    const ir2 = (await inspectAuthoringSpecIr({ entrypoint: tspV2Path })).ir
    const tsDiff = diffAuthoringSpecIr(ir1, ir2)

    const ir1Path = join(wsDir, 'ir1.json')
    const ir2Path = join(wsDir, 'ir2.json')
    writeFileSync(ir1Path, JSON.stringify(ir1, null, 2), 'utf8')
    writeFileSync(ir2Path, JSON.stringify(ir2, null, 2), 'utf8')

    const rustIrDiff = JSON.parse(
      execFileSync(bin, ['ir-diff', '--base', ir1Path, '--target', ir2Path, '--json'], {
        encoding: 'utf8',
      }),
    ) as {
      ok: boolean
      irDiff: {
        breakingCount: number
        additiveCount: number
        recommendedBump: string
      }
    }
    expect(rustIrDiff.ok).toBe(true)
    expect(rustIrDiff.irDiff.breakingCount).toBe(tsDiff.breakingCount)
    expect(rustIrDiff.irDiff.additiveCount).toBe(tsDiff.additiveCount)
    expect(rustIrDiff.irDiff.recommendedBump).toBe(tsDiff.recommendedBump)

    // Init, commit with IR, zstd pack & unpack
    execFileSync(bin, ['init', '--workspace', wsDir, '--json'], { encoding: 'utf8' })
    execFileSync(
      bin,
      ['commit', '--workspace', wsDir, '--message', 'With IR', '--ir-json', ir1Path, '--json'],
      { encoding: 'utf8' },
    )
    const packFile = join(wsDir, 'archive.svpack.zst')
    const packOut = JSON.parse(
      execFileSync(bin, ['pack', '--workspace', wsDir, '--out', packFile, '--json'], {
        encoding: 'utf8',
      }),
    ) as { ok: boolean; pack: { compressedBytes: number } }
    expect(packOut.ok).toBe(true)
    expect(packOut.pack.compressedBytes).toBeGreaterThan(0)

    const unpackDir = makeTempDir('interop-unpack-')
    execFileSync(bin, ['init', '--workspace', unpackDir, '--json'], { encoding: 'utf8' })
    const unpackOut = JSON.parse(
      execFileSync(bin, ['unpack', '--workspace', unpackDir, '--input', packFile, '--json'], {
        encoding: 'utf8',
      }),
    ) as { ok: boolean; unpack: { importedCommits: number } }
    expect(unpackOut.unpack.importedCommits).toBe(1)

    // Query Rust STDIO MCP Server via JSON-RPC 2.0
    const mcpRequests = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'vault_verify', arguments: {} },
      }),
    ].join('\n') + '\n'

    const mcpStdout = execFileSync(bin, ['mcp', '--workspace', unpackDir], {
      input: mcpRequests,
      encoding: 'utf8',
    })
    const responses = mcpStdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { id: number; result?: Record<string, unknown> })

    expect(responses.length).toBe(3)
    expect((responses[1]!.result?.tools as Array<{ name: string }>).map((t) => t.name)).toContain(
      'vault_verify',
    )
    const verifyStruct = responses[2]!.result?.structuredContent as { ok: boolean; checkedCommits: number }
    expect(verifyStruct.ok).toBe(true)
    expect(verifyStruct.checkedCommits).toBe(1)
  })

  it('produces bit-identical commitId and treeDigest across TS & Rust commits and rejects unsafe HTTP paths with 400', async () => {
    const bin = ensureRustBinary()
    const wsTs = makeTempDir('parity-ts-')
    const wsRs = makeTempDir('parity-rs-')

    const sampleMd = '# Canonical Test\n\n## Section 1\n\nDeterministic JSON tree & commit ID.\n'
    const sampleJson = '{"k":"v"}\n'
    for (const dir of [wsTs, wsRs]) {
      writeFileSync(join(dir, 'doc.md'), sampleMd, 'utf8')
      writeFileSync(join(dir, 'data.json'), sampleJson, 'utf8')
    }

    const fixedTime = '2026-12-10T11:30:00.000Z'
    const tsVault = await initSpecVault({ workspaceDir: wsTs })
    openManagers.push(tsVault)
    const tsOut = await tsVault.commitWorkspace({
      message: 'Canonical parity commit',
      branch: 'main',
      author: 'parity-bot',
      source: 'cli',
      createdAt: fixedTime,
    })

    execFileSync(bin, ['init', '--workspace', wsRs, '--json'], { encoding: 'utf8' })
    const rsOut = JSON.parse(
      execFileSync(
        bin,
        [
          'commit',
          '--workspace',
          wsRs,
          '--message',
          'Canonical parity commit',
          '--branch',
          'main',
          '--author',
          'parity-bot',
          '--created-at',
          fixedTime,
          '--json',
        ],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; commitId: string }

    expect(rsOut.commitId).toBe(tsOut.commit.commitId)
    const rsLog = JSON.parse(
      execFileSync(bin, ['log', '--workspace', wsRs, '--json'], { encoding: 'utf8' }),
    ) as { commits: Array<{ treeDigest: string }> }
    expect(rsLog.commits[0]!.treeDigest).toBe(tsOut.commit.treeDigest)

    // Verify live Rust axum server rejects malicious path traversal commit with HTTP 400
    const remoteDir = makeTempDir('interop-unsafe-srv-')
    const { url } = await spawnRustServer(remoteDir)
    const maliciousRes = await fetch(`${url}/v1/vault/commits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        format: 'spec-vault-commit/v1',
        commitId: 'b3:' + '1'.repeat(64),
        branch: 'main',
        parents: [],
        message: 'evil traversal',
        createdAt: fixedTime,
        treeDigest: 'b3:' + '2'.repeat(64),
        files: [
          {
            path: '../../escaped.txt',
            kind: 'other',
            digest: 'b3:' + '3'.repeat(64),
            size: 5,
          },
        ],
        provenance: { author: 'evil', source: 'cli' },
        tags: [],
      }),
    })
    expect(maliciousRes.status).toBe(400)
  })
})
