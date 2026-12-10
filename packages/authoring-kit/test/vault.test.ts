import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyMdMetaRegistryPins } from '../src/pins.js'
import {
  createCloudflareVaultWorker,
  createSpecVaultHttpHandler,
  createSpecVaultNodeServer,
  InMemorySpecVaultStore,
  initSpecVault,
  openSpecVault,
  type SpecVaultManager,
  type SpecVaultNodeServerHandle,
} from '../src/vault/index.js'

const PKG_ROOT = resolve(import.meta.dirname, '..')
const CLI_ENTRY = join(PKG_ROOT, 'dist/cli/index.js')

const tempRoots: string[] = []
const openManagers: SpecVaultManager[] = []
const openServers: SpecVaultNodeServerHandle[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

async function trackManager(manager: SpecVaultManager): Promise<SpecVaultManager> {
  openManagers.push(manager)
  return manager
}

afterEach(async () => {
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

const BASELINE_TSP = `// @md.domain id=vault-eval name="Vault Eval Domain" version=1.0.0 consumerProfile=authoring

alias ItemStatus = "draft" | "active";

model VaultDocFrontmatter {
  title: string;
  version: string;
}

// @md.recipe id=vault-item name="Vault Item" version=1.0.0 role=entity frontmatter=VaultDocFrontmatter
// @md.purpose Vault test item
model VaultItem {
  // @md.field role=identity
  id: string;
  summary: string;
  status: ItemStatus;
}
`

describe('@oa-sdk/authoring-kit/vault (Local-First Root + Simultaneous Remote Sync)', () => {
  it('Test 1: manages Local CAS + RapidHash V3 section indexing + single Markdown section cherry-pick restore', async () => {
    const wsDir = makeTempDir('vault-t1-')
    mkdirSync(join(wsDir, 'tsp'), { recursive: true })
    mkdirSync(join(wsDir, 'docs'), { recursive: true })
    writeFileSync(join(wsDir, 'tsp/domain.tsp'), BASELINE_TSP, 'utf8')
    const docPath = join(wsDir, 'docs/item.md')
    const docV1 = [
      '# Item Overview',
      '',
      'Baseline overview v1 text.',
      '',
      '## Alpha Section',
      '',
      'Alpha original content v1.',
      '',
      '## Beta Section',
      '',
      'Beta original content v1.',
      '',
    ].join('\n')
    writeFileSync(docPath, docV1, 'utf8')

    const vault = await trackManager(await initSpecVault({ workspaceDir: wsDir }))
    const c1 = await vault.commitWorkspace({
      message: 'Initial v1 baseline',
      tspEntrypoint: 'tsp/domain.tsp',
      tags: ['v1.0.0'],
      createdAt: '2026-12-10T01:00:00.000Z',
    })
    expect(c1.commit.commitId).toMatch(/^b3:[0-9a-f]{64}$/)
    expect(c1.ir?.recipes.map((r) => r.id)).toEqual(['vault-item'])

    const docV1Entry = c1.commit.files.find((f) => f.path === 'docs/item.md')
    expect(docV1Entry?.docSeal).toMatch(/^b3:[0-9a-f]{64}$/)
    expect(docV1Entry?.sections?.length).toBeGreaterThanOrEqual(3)

    const alphaSecV1 = docV1Entry!.sections!.find((s) => s.title === 'Alpha Section')!
    expect(alphaSecV1.hash).toMatch(/^rh3:[0-9a-f]{16}$/)

    // Reverse lookup via RapidHash V3 index
    const sectionMatches = await vault.store.findSectionsByHash(alphaSecV1.hash)
    expect(sectionMatches.some((m) => m.filePath === 'docs/item.md' && m.commitId === c1.commit.commitId)).toBe(true)

    // Modify both Alpha and Beta sections in v2
    const docV2 = [
      '# Item Overview',
      '',
      'Baseline overview v1 text.',
      '',
      '## Alpha Section',
      '',
      'Alpha modified in v2.',
      '',
      '## Beta Section',
      '',
      'Beta modified in v2.',
      '',
    ].join('\n')
    writeFileSync(docPath, docV2, 'utf8')
    const c2 = await vault.commitWorkspace({
      message: 'Modify alpha and beta sections',
      createdAt: '2026-12-10T01:01:00.000Z',
    })

    const diff = await vault.diffRefs(c1.commit.commitId, c2.commit.commitId)
    const mdDiff = diff.fileDiffs.find((f) => f.path === 'docs/item.md')
    expect(mdDiff?.status).toBe('modified')
    expect(
      mdDiff?.sectionDiffs?.filter((s) => s.status === 'modified').map((s) => s.title),
    ).toEqual(['Alpha Section', 'Beta Section'])

    // Cherry-pick restore ONLY Alpha Section from v1 while preserving Beta Section from v2
    await vault.restoreSnapshot({
      ref: 'v1.0.0',
      filePath: 'docs/item.md',
      sectionId: alphaSecV1.id,
    })

    const afterCherryPick = readFileSync(docPath, 'utf8')
    expect(afterCherryPick).toContain('Alpha original content v1.')
    expect(afterCherryPick).not.toContain('Alpha modified in v2.')
    expect(afterCherryPick).toContain('Beta modified in v2.')

    const integrity = await vault.verifyIntegrity()
    expect(integrity.ok).toBe(true)
    expect(integrity.issues).toEqual([])
  })

  it('Test 2: classifies TypeSpec IR additive vs breaking diffs and enforces rejectBreaking gate', async () => {
    const wsDir = makeTempDir('vault-t2-')
    mkdirSync(join(wsDir, 'tsp'), { recursive: true })
    const tspPath = join(wsDir, 'tsp/domain.tsp')
    writeFileSync(tspPath, BASELINE_TSP, 'utf8')

    const vault = await trackManager(await initSpecVault({ workspaceDir: wsDir }))
    const c1 = await vault.commitWorkspace({
      message: 'IR baseline',
      tspEntrypoint: 'tsp/domain.tsp',
      createdAt: '2026-12-10T02:00:00.000Z',
    })

    // Additive change: add optional field `notes?: string;` + enum value
    const additiveTsp = BASELINE_TSP.replace(
      'alias ItemStatus = "draft" | "active";',
      'alias ItemStatus = "draft" | "active" | "archived";',
    ).replace(
      '  status: ItemStatus;\n}',
      '  status: ItemStatus;\n  notes?: string;\n}',
    )
    writeFileSync(tspPath, additiveTsp, 'utf8')

    const c2 = await vault.commitWorkspace({
      message: 'Additive optional field & enum',
      tspEntrypoint: 'tsp/domain.tsp',
      rejectBreaking: true,
      createdAt: '2026-12-10T02:01:00.000Z',
    })

    const additiveDiff = await vault.diffRefs(c1.commit.commitId, c2.commit.commitId)
    expect(additiveDiff.irDiff).not.toBeNull()
    expect(additiveDiff.irDiff!.breakingCount).toBe(0)
    expect(additiveDiff.irDiff!.additiveCount).toBeGreaterThanOrEqual(2)
    expect(additiveDiff.irDiff!.recommendedBump).toBe('minor')

    // Breaking change: remove required field `summary: string;` & remove `"active"` enum member
    const breakingTsp = additiveTsp
      .replace('alias ItemStatus = "draft" | "active" | "archived";', 'alias ItemStatus = "draft";')
      .replace('  summary: string;\n', '')
    writeFileSync(tspPath, breakingTsp, 'utf8')

    await expect(
      vault.commitWorkspace({
        message: 'Should be rejected by breaking gate',
        tspEntrypoint: 'tsp/domain.tsp',
        rejectBreaking: true,
        createdAt: '2026-12-10T02:02:00.000Z',
      }),
    ).rejects.toThrow(/Breaking TypeSpec IR changes rejected/i)

    // HEAD stays at c2 when rejected
    expect((await vault.status()).headCommitId).toBe(c2.commit.commitId)

    // Allow explicit override (`rejectBreaking: false`) and inspect major bump diff
    const c3 = await vault.commitWorkspace({
      message: 'Intentional major breaking change',
      tspEntrypoint: 'tsp/domain.tsp',
      rejectBreaking: false,
      createdAt: '2026-12-10T02:03:00.000Z',
    })
    const breakingDiff = await vault.diffRefs(c2.commit.commitId, c3.commit.commitId)
    expect(breakingDiff.irDiff!.breakingCount).toBeGreaterThanOrEqual(2)
    expect(breakingDiff.irDiff!.recommendedBump).toBe('major')
  })

  it('Test 3: synchronizes 2 simultaneous workspaces over HTTP remote and rejects diverged CAS 409 conflict fail-closed', async () => {
    const remoteStore = new InMemorySpecVaultStore()
    const server = await createSpecVaultNodeServer(remoteStore, {
      authToken: 'secret-vault-token',
    })
    openServers.push(server)
    process.env.TEST_VAULT_TOKEN = 'secret-vault-token'

    const wsA = makeTempDir('vault-t3-a-')
    const wsB = makeTempDir('vault-t3-b-')
    writeFileSync(join(wsA, 'spec.md'), '# Shared Spec\n\n## Intro\n\nFrom A v1.\n', 'utf8')

    const vaultA = await trackManager(await initSpecVault({ workspaceDir: wsA }))
    await vaultA.addRemote({
      name: 'origin',
      kind: 'http',
      endpoint: server.url,
      syncMode: 'push-on-commit',
      authEnvVar: 'TEST_VAULT_TOKEN',
    })

    const vaultB = await trackManager(await initSpecVault({ workspaceDir: wsB }))
    await vaultB.addRemote({
      name: 'origin',
      kind: 'http',
      endpoint: server.url,
      syncMode: 'push-on-commit',
      authEnvVar: 'TEST_VAULT_TOKEN',
    })

    // Workspace A commits C1 -> pushed immediately on commit
    const c1 = await vaultA.commitWorkspace({
      message: 'A commits C1',
      createdAt: '2026-12-10T03:00:00.000Z',
    })
    expect(c1.remoteOutcomes[0]?.status).toBe('synced')
    expect((await remoteStore.getRef('heads/main'))?.commitId).toBe(c1.commit.commitId)

    // Workspace B pulls C1 -> fast-forwards and materializes spec.md
    const pullB = await vaultB.pull({ remote: 'origin', branch: 'main' })
    expect(pullB.status).toBe('fast-forwarded')
    expect(readFileSync(join(wsB, 'spec.md'), 'utf8')).toContain('From A v1.')

    // Workspace A advances remote to C2
    writeFileSync(join(wsA, 'spec.md'), '# Shared Spec\n\n## Intro\n\nFrom A v2.\n', 'utf8')
    const c2 = await vaultA.commitWorkspace({
      message: 'A advances to C2',
      createdAt: '2026-12-10T03:01:00.000Z',
    })
    expect(c2.remoteOutcomes[0]?.status).toBe('synced')

    // Workspace B independently commits C3 on parent C1 without pulling C2 -> push-on-commit hits conflict fail-closed
    writeFileSync(join(wsB, 'spec.md'), '# Shared Spec\n\n## Intro\n\nDivergent B v3.\n', 'utf8')
    const c3 = await vaultB.commitWorkspace({
      message: 'B divergent C3',
      createdAt: '2026-12-10T03:02:00.000Z',
    })
    expect(c3.remoteOutcomes[0]?.status).toBe('conflict')
    expect(c3.remoteOutcomes[0]?.detail).toContain('CONFLICT_DIVERGED_REF')

    // Also verify direct 409 status code over HTTP endpoint when CAS fails
    const cas409Res = await fetch(`${server.url}/v1/vault/refs/${encodeURIComponent('heads/main')}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-vault-token',
      },
      body: JSON.stringify({
        kind: 'branch',
        commitId: c3.commit.commitId,
        expectedCommitId: c1.commit.commitId,
      }),
    })
    expect(cas409Res.status).toBe(409)
    // Remote tip was never clobbered — still C2
    expect((await remoteStore.getRef('heads/main'))?.commitId).toBe(c2.commit.commitId)
    delete process.env.TEST_VAULT_TOKEN
  })

  it('Test 4: falls back gracefully to deferred-offline when remote is unreachable, then converges on sync()', async () => {
    const remoteStore = new InMemorySpecVaultStore()
    let server = await createSpecVaultNodeServer(remoteStore)
    const port = server.port
    const endpoint = server.url

    const wsDir = makeTempDir('vault-t4-')
    writeFileSync(join(wsDir, 'note.md'), '# Offline Resilience\n\n## State\n\nv1 online.\n', 'utf8')

    const vault = await trackManager(await initSpecVault({ workspaceDir: wsDir }))
    await vault.addRemote({
      name: 'origin',
      kind: 'http',
      endpoint,
      syncMode: 'push-on-commit',
    })

    const c1 = await vault.commitWorkspace({
      message: 'Online commit C1',
      createdAt: '2026-12-10T04:00:00.000Z',
    })
    expect(c1.remoteOutcomes[0]?.status).toBe('synced')

    // Shut down remote HTTP server to simulate offline outage
    await server.close()

    writeFileSync(join(wsDir, 'note.md'), '# Offline Resilience\n\n## State\n\nv2 written offline.\n', 'utf8')
    const c2 = await vault.commitWorkspace({
      message: 'Offline commit C2',
      createdAt: '2026-12-10T04:01:00.000Z',
    })
    expect(c2.commit.commitId).toMatch(/^b3:[0-9a-f]{64}$/)
    expect(c2.remoteOutcomes[0]?.status).toBe('deferred-offline')

    // Reconnect remote HTTP server on the same port and backing store
    server = await createSpecVaultNodeServer(remoteStore, { port })
    openServers.push(server)

    const synced = await vault.sync({ remote: 'origin', branch: 'main' })
    expect(synced.status).toBe('synced')
    expect((await remoteStore.getRef('heads/main'))?.commitId).toBe(c2.commit.commitId)
  })

  it('Test 5: supports HITL draft branch promotion to main and garbage collects abandoned draft blobs', async () => {
    const wsDir = makeTempDir('vault-t5-')
    writeFileSync(join(wsDir, 'doc.md'), '# Doc\n\n## Body\n\nMain baseline.\n', 'utf8')

    const vault = await trackManager(await initSpecVault({ workspaceDir: wsDir }))
    const base = await vault.commitWorkspace({
      message: 'Main baseline',
      branch: 'main',
      createdAt: '2026-12-10T05:00:00.000Z',
    })

    // Create abandoned draft branch with unique file
    await vault.createBranch('draft/rejected-run', 'main')
    writeFileSync(join(wsDir, 'abandoned-secret.txt'), 'ONLY_IN_REJECTED_DRAFT_RUN', 'utf8')
    await vault.commitWorkspace({
      message: 'Rejected draft run',
      branch: 'draft/rejected-run',
      source: 'hitl-draft',
      runId: 'rejected-run',
      createdAt: '2026-12-10T05:01:00.000Z',
    })

    // Create approved draft branch from main
    await vault.restoreSnapshot({ commitId: base.commit.commitId, cleanExtraFiles: true })
    await vault.createBranch('draft/approved-run', 'main')
    writeFileSync(join(wsDir, 'doc.md'), '# Doc\n\n## Body\n\nApproved draft content.\n', 'utf8')
    await vault.commitWorkspace({
      message: 'Approved draft run',
      branch: 'draft/approved-run',
      source: 'hitl-draft',
      runId: 'approved-run',
      createdAt: '2026-12-10T05:02:00.000Z',
    })

    const promoted = await vault.promoteRef({
      sourceRef: 'draft/approved-run',
      targetBranch: 'main',
      message: 'Promote HITL approved draft',
      runId: 'approved-run',
    })
    expect(promoted.commit.parents.length).toBe(2)

    // Delete abandoned draft ref -> dry-run & apply GC should reclaim abandoned blob
    await vault.store.deleteRef('heads/draft/rejected-run')
    const dryGc = await vault.gc({ dryRun: true })
    expect(dryGc.dryRun).toBe(true)
    expect(dryGc.prunedBlobs).toBeGreaterThanOrEqual(1)

    const appliedGc = await vault.gc({ dryRun: false })
    expect(appliedGc.dryRun).toBe(false)
    expect(appliedGc.prunedBlobs).toBe(dryGc.prunedBlobs)

    const integrity = await vault.verifyIntegrity()
    expect(integrity.ok).toBe(true)
  })

  it('Test 6: runs full oa-authoring vault CLI workflow (init, commit, status, log, remote add, push, verify, gc)', async () => {
    const wsDir = makeTempDir('vault-t6-ws-')
    const remoteDir = makeTempDir('vault-t6-remote-')
    writeFileSync(join(wsDir, 'spec.md'), '# CLI Spec\n\n## Section A\n\nCLI body content.\n', 'utf8')

    // Initialize bare local-dir remote vault store directory
    const remoteInit = await initSpecVault({ workspaceDir: remoteDir, vaultDir: remoteDir })
    await remoteInit.close()

    const runCli = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [CLI_ENTRY, ...args, '--json'], {
          cwd: wsDir,
          encoding: 'utf8',
        }),
      )

    const initOut = runCli(['vault', 'init', '--workspace', wsDir])
    expect(initOut.ok).toBe(true)

    const commitOut = runCli([
      'vault',
      'commit',
      '--workspace',
      wsDir,
      '--message',
      'CLI commit 1',
      '--author',
      'cli-tester',
    ])
    expect(commitOut.ok).toBe(true)
    expect(commitOut.commitId).toMatch(/^b3:[0-9a-f]{64}$/)

    const statusOut = runCli(['vault', 'status', '--workspace', wsDir])
    expect(statusOut.workspaceDirty).toBe(false)
    expect(statusOut.headCommitId).toBe(commitOut.commitId)

    const logOut = runCli(['vault', 'log', '--workspace', wsDir])
    expect(logOut.count).toBe(1)

    const remoteOut = runCli([
      'vault',
      'remote',
      'add',
      '--workspace',
      wsDir,
      '--name',
      'backup',
      '--kind',
      'local-dir',
      '--endpoint',
      remoteDir,
      '--sync-mode',
      'push-on-commit',
    ])
    expect(remoteOut.remotes.length).toBe(1)

    const pushOut = runCli(['vault', 'push', '--workspace', wsDir, '--remote', 'backup'])
    expect(pushOut.ok).toBe(true)
    expect(pushOut.outcome.status).toBe('synced')

    const verifyOut = runCli(['vault', 'verify', '--workspace', wsDir])
    expect(verifyOut.ok).toBe(true)

    const gcOut = runCli(['vault', 'gc', '--workspace', wsDir])
    expect(gcOut.ok).toBe(true)
    expect(gcOut.prunedBlobs).toBe(0)

    const reopened = await openSpecVault({ workspaceDir: wsDir })
    try {
      expect(existsSync(join(wsDir, '.spec-vault/vault.sqlite'))).toBe(true)
      expect((await reopened.status()).headCommitId).toBe(commitOut.commitId)
    } finally {
      await reopened.close()
    }
  })

  it('Test 7: preserves multi-parent side-branch ancestors on push and enforces fail-closed auth/key/body/pin invariants', async () => {
    // 1. Multi-parent promoteRef push must NOT drop side-branch ancestors (zero BROKEN_PARENT on remote)
    const wsLocal = makeTempDir('vault-t7-local-')
    const wsRemote = makeTempDir('vault-t7-remote-')
    writeFileSync(join(wsLocal, 'spec.md'), '# Base\n\n## Intro\n\nV1.\n', 'utf8')

    const remoteVault = await trackManager(await initSpecVault({ workspaceDir: wsRemote }))
    const srv = await createSpecVaultNodeServer(remoteVault.store, {
      authToken: 'hardened-token',
      maxBodyBytes: 1024 * 1024,
    })
    openServers.push(srv)

    process.env.T7_VAULT_TOKEN = 'hardened-token'
    try {
      const localVault = await trackManager(await initSpecVault({ workspaceDir: wsLocal }))
      await localVault.addRemote({
        name: 'origin',
        kind: 'http',
        endpoint: srv.url,
        syncMode: 'manual',
        authEnvVar: 'T7_VAULT_TOKEN',
      })

      const c1 = await localVault.commitWorkspace({ message: 'base on main', branch: 'main' })
      expect((await localVault.push({ remote: 'origin', branch: 'main' })).status).toBe('synced')

      // Create side branch with 2 commits, then promote back to main (2 parents: [c1, side2])
      await localVault.createBranch('draft/side', 'main')
      writeFileSync(join(wsLocal, 'spec.md'), '# Base\n\n## Intro\n\nSide 1.\n', 'utf8')
      await localVault.commitWorkspace({ message: 'side 1', branch: 'draft/side' })
      writeFileSync(join(wsLocal, 'spec.md'), '# Base\n\n## Intro\n\nSide 2.\n', 'utf8')
      await localVault.commitWorkspace({ message: 'side 2', branch: 'draft/side' })

      const promoted = await localVault.promoteRef({
        sourceRef: 'draft/side',
        targetBranch: 'main',
        message: 'promote side branch',
      })
      expect(promoted.commit.parents).toHaveLength(2)
      expect(promoted.commit.parents[0]).toBe(c1.commit.commitId)

      const pushPromoted = await localVault.push({ remote: 'origin', branch: 'main' })
      expect(pushPromoted.status).toBe('synced')
      expect(pushPromoted.uploadedCommits).toBe(3) // side1, side2, promoted
      const remoteIntegrity = await remoteVault.verifyIntegrity()
      expect(remoteIntegrity.ok).toBe(true)
      expect(remoteIntegrity.issues).toEqual([])
    } finally {
      delete process.env.T7_VAULT_TOKEN
    }

    // 2. Fail-closed HTTP handler: blank authToken rejects with 401; malformed JSON -> 400 INVALID_JSON; invalid ref -> 400
    const memStore = new InMemorySpecVaultStore()
    const blankAuthHandler = createSpecVaultHttpHandler(memStore, { authToken: '' })
    expect(
      (await blankAuthHandler(new Request('http://vault.local/v1/vault/health'))).status,
    ).toBe(401)

    const openHandler = createSpecVaultHttpHandler(memStore)
    const badJsonRes = await openHandler(
      new Request('http://vault.local/v1/vault/commits', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-valid-json',
      }),
    )
    expect(badJsonRes.status).toBe(400)
    expect(((await badJsonRes.json()) as { error: string }).error).toBe('INVALID_JSON')

    const badRefRes = await openHandler(
      new Request('http://vault.local/v1/vault/refs/heads%2F..%2Fescape'),
    )
    expect(badRefRes.status).toBe(400)
    expect(((await badRefRes.json()) as { error: string }).error).toBe('INVALID_REF_NAME')

    // 3. Node server body cap returns 413 PAYLOAD_TOO_LARGE
    const tinySrv = await createSpecVaultNodeServer(memStore, { maxBodyBytes: 64 })
    openServers.push(tinySrv)
    const hugeRes = await fetch(`${tinySrv.url}/v1/vault/commits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'x'.repeat(256) }),
    })
    expect(hugeRes.status).toBe(413)
    expect(((await hugeRes.json()) as { error: string }).error).toBe('PAYLOAD_TOO_LARGE')

    // 4. createCloudflareVaultWorker rejects '.' / '..' and enforces VAULT_TOKEN BEFORE idFromName
    let doSpawned = 0
    const cfWorker = createCloudflareVaultWorker()
    const fakeEnv = {
      VAULT_TOKEN: 'edge-token',
      SPEC_VAULT: {
        idFromName: (name: string) => {
          doSpawned += 1
          return name
        },
        get: () => ({
          fetch: async () => new Response('ok', { status: 200 }),
        }),
      },
    }
    expect(
      (
        await cfWorker.fetch(
          new Request('https://edge.local/v1/vault/health', {
            headers: { 'x-vault-key': '..', authorization: 'Bearer edge-token' },
          }),
          fakeEnv,
        )
      ).status,
    ).toBe(400)
    expect(
      (
        await cfWorker.fetch(
          new Request('https://edge.local/v1/vault/health', {
            headers: { 'x-vault-key': 'valid-tenant' },
          }),
          fakeEnv,
        )
      ).status,
    ).toBe(401)
    expect(doSpawned).toBe(0)

    // 5. Fail-closed pin integrity: omitted sha256 or wrong format must fail
    const pinDir = makeTempDir('vault-t7-pin-')
    writeFileSync(join(pinDir, 'recipe.json'), '{"ok":true}\n', 'utf8')
    const regPath = join(pinDir, 'registry.json')
    writeFileSync(
      regPath,
      JSON.stringify({
        format: 'md-meta-recipe-registry/v1',
        entries: [{ id: 'r1', file: 'recipe.json' }],
      }),
      'utf8',
    )
    const pinReport = verifyMdMetaRegistryPins(regPath)
    expect(pinReport.valid).toBe(false)
    expect(pinReport.mismatches.some((m) => m.reason.includes('SHA-256'))).toBe(true)
  })
})
