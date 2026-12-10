import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeVaultTreeDigest,
  diffWorkspaceScans,
  initSpecVault,
  loadScanManifest,
  saveScanManifest,
  scanWorkspace,
  type SpecVaultManager,
  verifyWorkspaceAgainstManifest,
  WorkspaceScanManifestZodSchema,
} from '../src/index.js'

const PKG_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(PKG_ROOT, '../..')
const CLI_ENTRY = join(PKG_ROOT, 'dist/cli/index.js')
const RUST_BIN = join(REPO_ROOT, 'crates/spec-vault-rs/target/debug/spec-vault')

const tempRoots: string[] = []
const openManagers: SpecVaultManager[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function seedSampleWorkspace(wsDir: string): void {
  mkdirSync(join(wsDir, 'specs'), { recursive: true })
  mkdirSync(join(wsDir, 'docs'), { recursive: true })
  writeFileSync(
    join(wsDir, 'specs/main.tsp'),
    '// @md.domain id="demo" prefix="DEM"\nmodel Item {\n  id: string;\n}\n',
    'utf8',
  )
  writeFileSync(
    join(wsDir, 'docs/guide.md'),
    '# Guide Title\n\n## Alpha\n\nFirst section body.\n\n## Beta\n\nSecond section body.\n',
    'utf8',
  )
  writeFileSync(join(wsDir, 'manifest.json'), '{"version":1}\n', 'utf8')
}

afterEach(async () => {
  while (openManagers.length > 0) {
    await openManagers.pop()!.close()
  }
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

describe('WorkspaceScanner (workspace-scan/v1 & hash-spec/v1 local verification)', () => {
  it('scans a Vault-free folder cleanly without creating any cache file when cachePath is omitted', () => {
    const wsDir = makeTempDir('scan-standalone-')
    seedSampleWorkspace(wsDir)

    const result = scanWorkspace({ workspaceDir: wsDir })
    const parsed = WorkspaceScanManifestZodSchema.parse(result.manifest)

    expect(parsed.format).toBe('workspace-scan/v1')
    expect(parsed.hashSpec).toBe('hash-spec/v1')
    expect(parsed.treeDigest).toBe(computeVaultTreeDigest(result.manifest.files))
    expect(parsed.stats.totalFiles).toBe(3)
    expect(parsed.stats.markdownFiles).toBe(1)
    expect(parsed.stats.totalSections).toBe(3)
    expect(parsed.stats.cacheHits).toBe(0)
    expect(parsed.stats.cacheMisses).toBe(3)

    const paths = parsed.files.map((f) => f.path)
    expect(paths).toEqual(['docs/guide.md', 'manifest.json', 'specs/main.tsp'])
    expect(existsSync(join(wsDir, '.spec-vault'))).toBe(false)
    expect(existsSync(join(wsDir, '.spec-scan-cache.json'))).toBe(false)
  })

  it('tracks incremental stat(mtimeMs, size) cache hits/misses, single-file updates, and deletions', () => {
    const wsDir = makeTempDir('scan-cache-')
    seedSampleWorkspace(wsDir)
    const cachePath = join(wsDir, '.spec-scan-cache.json')

    const first = scanWorkspace({ workspaceDir: wsDir, cachePath })
    expect(first.manifest.stats.cacheHits).toBe(0)
    expect(first.manifest.stats.cacheMisses).toBe(3)
    expect(existsSync(cachePath)).toBe(true)

    // Re-scan unchanged workspace -> 100% cache hit, cache file itself ignored
    const second = scanWorkspace({ workspaceDir: wsDir, cachePath })
    expect(second.manifest.stats.totalFiles).toBe(3)
    expect(second.manifest.stats.cacheHits).toBe(3)
    expect(second.manifest.stats.cacheMisses).toBe(0)
    expect(second.manifest.treeDigest).toBe(first.manifest.treeDigest)

    // Modify one file (change length + bump mtime explicitly)
    writeFileSync(join(wsDir, 'manifest.json'), '{"version":2,"updated":true}\n', 'utf8')
    const st = statSync(join(wsDir, 'manifest.json'))
    utimesSync(join(wsDir, 'manifest.json'), st.atime, new Date(st.mtimeMs + 2000))

    const third = scanWorkspace({ workspaceDir: wsDir, cachePath })
    expect(third.manifest.stats.cacheHits).toBe(2)
    expect(third.manifest.stats.cacheMisses).toBe(1)
    expect(third.manifest.treeDigest).not.toBe(first.manifest.treeDigest)

    // Delete one file -> dropped cleanly from manifest
    rmSync(join(wsDir, 'specs/main.tsp'))
    const fourth = scanWorkspace({ workspaceDir: wsDir, cachePath })
    expect(fourth.manifest.stats.totalFiles).toBe(2)
    expect(fourth.manifest.stats.cacheHits).toBe(2)
    expect(fourth.manifest.stats.cacheMisses).toBe(0)
  })

  it('enforces .vaultignore (dirs, globs, comments, negation), include/exclude globs, and SpecVaultManager reuse', async () => {
    const wsDir = makeTempDir('scan-ignore-')
    seedSampleWorkspace(wsDir)
    mkdirSync(join(wsDir, 'drafts/sub'), { recursive: true })
    writeFileSync(join(wsDir, 'drafts/scratch.md'), '# Scratch\n\nIgnored.\n', 'utf8')
    writeFileSync(join(wsDir, 'drafts/keep.md'), '# Kept Draft\n\nMust stay.\n', 'utf8')
    writeFileSync(join(wsDir, 'docs/notes.tmp'), 'temporary notes\n', 'utf8')
    writeFileSync(
      join(wsDir, '.vaultignore'),
      [
        '# Ignore temp files and drafts except drafts/keep.md',
        '*.tmp',
        'drafts/',
        '!drafts/keep.md',
        '',
      ].join('\n'),
      'utf8',
    )

    const scanRes = scanWorkspace({ workspaceDir: wsDir })
    const paths = scanRes.manifest.files.map((f) => f.path)
    expect(paths).toContain('drafts/keep.md')
    expect(paths).toContain('.vaultignore')
    expect(paths).not.toContain('drafts/scratch.md')
    expect(paths).not.toContain('docs/notes.tmp')

    const onlyMd = scanWorkspace({ workspaceDir: wsDir, include: ['**/*.md'] })
    expect(onlyMd.manifest.files.map((f) => f.path)).toEqual([
      'docs/guide.md',
      'drafts/keep.md',
    ])

    // Verify SpecVaultManager.commitWorkspace reuses scanner and honors .vaultignore + scan-cache
    const vault = await initSpecVault({ workspaceDir: wsDir })
    openManagers.push(vault)
    const c1 = await vault.commitWorkspace({ message: 'Respect .vaultignore' })
    const committedPaths = c1.commit.files.map((f) => f.path)
    expect(committedPaths).toContain('drafts/keep.md')
    expect(committedPaths).not.toContain('drafts/scratch.md')
    expect(committedPaths).not.toContain('docs/notes.tmp')
    expect(existsSync(join(wsDir, '.spec-vault/scan-cache.json'))).toBe(true)

    const status = await vault.status()
    expect(status.workspaceDirty).toBe(false)
  })

  it('pinpoints only modified RapidHash V3 Markdown sections in diffWorkspaceScans', () => {
    const wsDir = makeTempDir('scan-diff-')
    seedSampleWorkspace(wsDir)
    const base = scanWorkspace({ workspaceDir: wsDir }).manifest

    writeFileSync(
      join(wsDir, 'docs/guide.md'),
      '# Guide Title\n\n## Alpha\n\nFirst section body UPDATED.\n\n## Beta\n\nSecond section body.\n',
      'utf8',
    )
    const next = scanWorkspace({ workspaceDir: wsDir }).manifest

    const diff = diffWorkspaceScans(base, next)
    expect(diff.treeChanged).toBe(true)
    expect(diff.modified).toEqual(['docs/guide.md'])
    expect(diff.added).toEqual([])
    expect(diff.removed).toEqual([])
    expect(diff.unchangedCount).toBe(2)

    expect(diff.changedSectionTargets).toHaveLength(1)
    const target = diff.changedSectionTargets[0]!
    expect(target.path).toBe('docs/guide.md')
    expect(target.sectionId).toBe('sec_02-alpha')
    expect(target.status).toBe('modified')
    expect(target.baseHash).toMatch(/^rh3:[0-9a-f]{16}$/)
    expect(target.targetHash).toMatch(/^rh3:[0-9a-f]{16}$/)
    expect(target.baseHash).not.toBe(target.targetHash)
  })

  it('catches same-size tampering (bypassing mtime/size cache), missing files, and extra files in verifyWorkspaceAgainstManifest', () => {
    const wsDir = makeTempDir('scan-verify-')
    seedSampleWorkspace(wsDir)
    const cachePath = join(wsDir, '.spec-scan-cache.json')
    const baseline = scanWorkspace({ workspaceDir: wsDir, cachePath }).manifest

    const cleanReport = verifyWorkspaceAgainstManifest({ workspaceDir: wsDir, baseline })
    expect(cleanReport.ok).toBe(true)
    expect(cleanReport.issues).toEqual([])

    // Tamper docs/guide.md with IDENTICAL byte length AND restored original mtime!
    const guidePath = join(wsDir, 'docs/guide.md')
    const origStat = statSync(guidePath)
    writeFileSync(
      guidePath,
      '# Guide Title\n\n## Alpha\n\nFirst section XXXX.\n\n## Beta\n\nSecond section body.\n',
      'utf8',
    )
    utimesSync(guidePath, origStat.atime, origStat.mtime)

    const tamperedReport = verifyWorkspaceAgainstManifest({ workspaceDir: wsDir, baseline })
    expect(tamperedReport.ok).toBe(false)
    expect(tamperedReport.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(['DIGEST_MISMATCH', 'DOC_SEAL_MISMATCH', 'SECTION_HASH_MISMATCH']),
    )

    // Restore original, then delete manifest.json + add extra.txt
    writeFileSync(
      guidePath,
      '# Guide Title\n\n## Alpha\n\nFirst section body.\n\n## Beta\n\nSecond section body.\n',
      'utf8',
    )
    rmSync(join(wsDir, 'manifest.json'))
    writeFileSync(join(wsDir, 'extra.txt'), 'extra\n', 'utf8')

    const missingAndExtra = verifyWorkspaceAgainstManifest({ workspaceDir: wsDir, baseline })
    expect(missingAndExtra.ok).toBe(false)
    expect(missingAndExtra.issues.map((i) => i.code).sort()).toEqual([
      'EXTRA_FILE',
      'MISSING_FILE',
    ])

    // Recreate manifest.json while keeping extra.txt, verify with allowExtraFiles: true
    writeFileSync(join(wsDir, 'manifest.json'), '{"version":1}\n', 'utf8')
    const allowExtra = verifyWorkspaceAgainstManifest({
      workspaceDir: wsDir,
      baseline,
      allowExtraFiles: true,
    })
    expect(allowExtra.ok).toBe(true)
    expect(allowExtra.issues).toEqual([])
  })

  it('exercises oa-authoring scan, scan verify, and scan diff CLI subcommands', () => {
    const wsDir = makeTempDir('scan-cli-')
    seedSampleWorkspace(wsDir)
    const outDir = makeTempDir('scan-cli-out-')
    const manifestPath = join(outDir, 'baseline.json')

    const scanJson = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_ENTRY, 'scan', '--dir', wsDir, '--out', manifestPath, '--json'],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; manifest: ReturnType<typeof loadScanManifest> }
    expect(scanJson.ok).toBe(true)
    expect(scanJson.manifest.stats.totalFiles).toBe(3)
    expect(loadScanManifest(manifestPath).treeDigest).toBe(scanJson.manifest.treeDigest)

    const verifyOk = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_ENTRY, 'scan', 'verify', '--dir', wsDir, '--baseline', manifestPath, '--json'],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean }
    expect(verifyOk.ok).toBe(true)

    // Mutate section -> CLI scan diff reports it, CLI scan verify exits 1
    writeFileSync(
      join(wsDir, 'docs/guide.md'),
      '# Guide Title\n\n## Alpha\n\nFirst section CLI edit.\n\n## Beta\n\nSecond section body.\n',
      'utf8',
    )
    const diffOut = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_ENTRY, 'scan', 'diff', '--dir', wsDir, '--base', manifestPath, '--json'],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; diff: { changedSectionTargets: Array<{ sectionId: string }> } }
    expect(diffOut.ok).toBe(true)
    expect(diffOut.diff.changedSectionTargets[0]?.sectionId).toBe('sec_02-alpha')

    const verifyFail = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'scan', 'verify', '--dir', wsDir, '--baseline', manifestPath, '--json'],
      { encoding: 'utf8' },
    )
    expect(verifyFail.status).toBe(1)
    expect((JSON.parse(verifyFail.stdout) as { ok: boolean }).ok).toBe(false)
  })

  it('achieves bit-exact TS <-> Rust scan parity, cross-verifies manifests, and runs MCP vault_scan without .spec-vault', () => {
    expect(existsSync(RUST_BIN)).toBe(true)

    const wsDir = makeTempDir('scan-parity-')
    seedSampleWorkspace(wsDir)
    mkdirSync(join(wsDir, 'drafts'), { recursive: true })
    writeFileSync(join(wsDir, 'drafts/skip.md'), '# Skip\n', 'utf8')
    writeFileSync(join(wsDir, 'drafts/keep.md'), '# Keep\n\n## 한글 섹션\n\n한국어 본문.\n', 'utf8')
    writeFileSync(join(wsDir, 'docs/README_UPPER.md'), '# Upper\n\n## Detail\n\nUpper case filename.\n', 'utf8')
    writeFileSync(join(wsDir, '.vaultignore'), 'drafts/\n!drafts/keep.md\n', 'utf8')

    const tsRes = scanWorkspace({ workspaceDir: wsDir })
    const outDir = makeTempDir('scan-parity-out-')
    const tsManifestPath = join(outDir, 'ts-manifest.json')
    saveScanManifest(tsManifestPath, tsRes.manifest)

    const rsScanOut = JSON.parse(
      execFileSync(RUST_BIN, ['scan', '--workspace', wsDir, '--json'], { encoding: 'utf8' }),
    ) as { ok: boolean; manifest: typeof tsRes.manifest }
    expect(rsScanOut.ok).toBe(true)

    // Exact bit-for-bit parity between TS and Rust
    expect(rsScanOut.manifest.treeDigest).toBe(tsRes.manifest.treeDigest)
    expect(rsScanOut.manifest.files.length).toBe(tsRes.manifest.files.length)
    for (let i = 0; i < tsRes.manifest.files.length; i += 1) {
      const tsFile = tsRes.manifest.files[i]!
      const rsFile = rsScanOut.manifest.files[i]!
      expect(rsFile.path).toBe(tsFile.path)
      expect(rsFile.kind).toBe(tsFile.kind)
      expect(rsFile.digest).toBe(tsFile.digest)
      expect(rsFile.docSeal).toBe(tsFile.docSeal)
      expect(rsFile.sections?.map((s) => ({ id: s.id, hash: s.hash }))).toEqual(
        tsFile.sections?.map((s) => ({ id: s.id, hash: s.hash })),
      )
    }

    // Rust verifies TS-generated manifest -> ok: true
    const rsVerifyOk = JSON.parse(
      execFileSync(
        RUST_BIN,
        ['scan', '--workspace', wsDir, '--verify', tsManifestPath, '--json'],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; issues: unknown[] }
    expect(rsVerifyOk.ok).toBe(true)
    expect(rsVerifyOk.issues).toEqual([])

    // Verify Rust MCP `vault_scan` works on a workspace with ZERO `.spec-vault`
    expect(existsSync(join(wsDir, '.spec-vault'))).toBe(false)
    const mcpRequests = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'vault_scan', arguments: {} },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'vault_scan', arguments: { baselinePath: tsManifestPath } },
      }),
    ].join('\n') + '\n'

    const mcpStdout = execFileSync(RUST_BIN, ['mcp', '--workspace', wsDir], {
      input: mcpRequests,
      encoding: 'utf8',
    })
    const responses = mcpStdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { id: number; result?: Record<string, unknown> })
    expect(responses).toHaveLength(4)

    const toolNames = (responses[1]!.result?.tools as Array<{ name: string }>).map((t) => t.name)
    expect(toolNames).toHaveLength(7)
    expect(toolNames).toContain('vault_scan')

    const mcpManifest = responses[2]!.result?.structuredContent as { treeDigest: string }
    expect(mcpManifest.treeDigest).toBe(tsRes.manifest.treeDigest)

    const mcpVerify = responses[3]!.result?.structuredContent as { ok: boolean }
    expect(mcpVerify.ok).toBe(true)

    // Tamper and assert Rust CLI exits with code 1
    writeFileSync(join(wsDir, 'manifest.json'), '{"version":99}\n', 'utf8')
    const rsVerifyFail = spawnSync(
      RUST_BIN,
      ['scan', '--workspace', wsDir, '--verify', tsManifestPath, '--json'],
      { encoding: 'utf8' },
    )
    expect(rsVerifyFail.status).toBe(1)
    expect((JSON.parse(rsVerifyFail.stdout) as { ok: boolean }).ok).toBe(false)
  })
})
