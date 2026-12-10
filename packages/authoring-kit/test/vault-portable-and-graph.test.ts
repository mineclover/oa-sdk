import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { inspectAuthoringSpecIr } from '../src/compiler/index.js'
import {
  analyzeVaultImpact,
  assertSafeVaultRelPath,
  createCloudflareDurableObjectVault,
  createCloudflareVaultWorker,
  HttpSpecVaultRemoteTransport,
  InMemorySpecVaultStore,
  initSpecVault,
  PortableSqliteSpecVaultStore,
  projectVaultToSemanticGraph,
  SqliteTableVaultBlobStorage,
  syncVaultProjectionToGraphDb,
  VaultFileEntryZodSchema,
  type SpecVaultManager,
  type VaultDoSqlStorageCursor,
  type VaultDoStorageLike,
  type VaultR2BucketLike,
  type VaultR2ObjectBodyLike,
  type VaultSqliteBindPrimitive,
  type VaultWebSqliteLike,
  WebVaultSqliteDatabase,
} from '../src/vault/index.js'

const nodeRequire = createRequire(import.meta.url)
const { DatabaseSync } = nodeRequire('node:sqlite') as {
  DatabaseSync: typeof NodeDatabaseSync
}

const PKG_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(PKG_ROOT, '../..')
const CLI_ENTRY = join(PKG_ROOT, 'dist/cli/index.js')
const CHARACTER_BIBLE_DIR = join(REPO_ROOT, 'examples/authoring-oa-sdk/character-bible')
const BUN_GRAPH_DB_CORE_DIST = join(REPO_ROOT, 'references/bun-graph-db/dist/core/index.js')

const tempRoots: string[] = []
const openManagers: SpecVaultManager[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterEach(async () => {
  while (openManagers.length > 0) {
    await openManagers.pop()!.close()
  }
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

/**
 * Wraps Node's `node:sqlite` DatabaseSync into a faithful Cloudflare Durable Object
 * `ctx.storage.sql` mock enforcing the 100-parameter hard limit and `rowsWritten`.
 */
function createMockDoStorage(): {
  readonly storage: VaultDoStorageLike
  close(): void
} {
  const raw = new DatabaseSync(':memory:')
  const storage: VaultDoStorageLike = {
    sql: {
      exec<TRow = Record<string, unknown>>(
        query: string,
        ...bindings: unknown[]
      ): VaultDoSqlStorageCursor<TRow> {
        if (bindings.length > 100) {
          throw new Error(`DO SQLite limit exceeded: ${bindings.length}`)
        }
        const trimmed = query.trim().toUpperCase()
        const isQueryLike =
          trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA')
        let rows: TRow[] = []
        let rowsWritten = 0
        if (isQueryLike) {
          rows = raw.prepare(query).all(...(bindings as never[])) as TRow[]
        } else if (bindings.length === 0 && query.includes(';')) {
          raw.exec(query)
        } else {
          const res = raw.prepare(query).run(...(bindings as never[]))
          rowsWritten = Number(res.changes)
        }
        return {
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          toArray: () => rows,
          rowsRead: rows.length,
          rowsWritten,
        }
      },
    },
    transactionSync<T>(callback: () => T): T {
      raw.exec('BEGIN IMMEDIATE')
      try {
        const result = callback()
        raw.exec('COMMIT')
        return result
      } catch (error) {
        raw.exec('ROLLBACK')
        throw error
      }
    },
  }
  return {
    storage,
    close: () => raw.close(),
  }
}

function createMockR2Bucket(): {
  readonly bucket: VaultR2BucketLike
  readonly keys: () => string[]
} {
  const objects = new Map<
    string,
    { bytes: Uint8Array; customMetadata?: Record<string, string> | undefined }
  >()

  const bucket: VaultR2BucketLike = {
    async head(key: string) {
      const hit = objects.get(key)
      return hit ? { size: hit.bytes.byteLength } : null
    },
    async put(key, value, options) {
      let bytes: Uint8Array
      if (typeof value === 'string') {
        bytes = new TextEncoder().encode(value)
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value)
      } else {
        bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      }
      objects.set(key, {
        bytes: new Uint8Array(bytes),
        customMetadata: options?.customMetadata,
      })
    },
    async get(key: string): Promise<VaultR2ObjectBodyLike | null> {
      const hit = objects.get(key)
      if (!hit) return null
      const copy = new Uint8Array(hit.bytes)
      return {
        size: copy.byteLength,
        customMetadata: hit.customMetadata,
        async arrayBuffer() {
          return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)
        },
      }
    },
    async delete(keys) {
      const list = typeof keys === 'string' ? [keys] : keys
      for (const k of list) objects.delete(k)
    },
    async list(options) {
      const prefix = options?.prefix ?? ''
      const matched = Array.from(objects.entries())
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, v]) => ({ key, size: v.bytes.byteLength }))
      return { objects: matched, truncated: false }
    },
  }

  return {
    bucket,
    keys: () => Array.from(objects.keys()).sort(),
  }
}

/**
 * Wraps Node `DatabaseSync` as a minimal Browser WASM `sql.js` like engine (`VaultWebSqliteLike`).
 */
function createMockWebSqlite(): VaultWebSqliteLike {
  const raw = new DatabaseSync(':memory:')
  let lastChanges = 0
  return {
    exec(sql: string, params: readonly VaultSqliteBindPrimitive[] = []) {
      const stmt = raw.prepare(sql)
      const rows = stmt.all(...(params as never[])) as Array<Record<string, unknown>>
      if (rows.length === 0) return []
      const columns = Object.keys(rows[0]!)
      const values = rows.map((r) => columns.map((c) => r[c]))
      return [{ columns, values }]
    },
    run(sql: string, params: readonly VaultSqliteBindPrimitive[] = []) {
      const trimmed = sql.trim().toUpperCase()
      if (
        trimmed.startsWith('CREATE ') ||
        trimmed.startsWith('BEGIN') ||
        trimmed === 'COMMIT' ||
        trimmed === 'ROLLBACK'
      ) {
        raw.exec(sql)
        lastChanges = 0
        return
      }
      const res = raw.prepare(sql).run(...(params as never[]))
      lastChanges = Number(res.changes)
    },
    getRowsModified: () => lastChanges,
    close: () => raw.close(),
  }
}

describe('Spec Vault Track 1: 3-Runtime Portable Ports, Cloudflare DO/R2 & bun-graph-db Semantic Projection', () => {
  it('routes multi-tenant HTTP sync into Cloudflare DO SQLite + R2 CAS and rejects diverged CAS 409', async () => {
    const doA = createMockDoStorage()
    const r2A = createMockR2Bucket()
    const doVaultA = createCloudflareDurableObjectVault(doA.storage, {
      r2Bucket: r2A.bucket,
      r2KeyPrefix: 'tenant-alpha',
      authToken: 'cf-do-secret',
    })

    const worker = createCloudflareVaultWorker()
    const workerFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const req = new Request(url, init)
      // Inject X-Vault-Key for DO routing in mock fetch
      const headers = new Headers(req.headers)
      if (!headers.has('x-vault-key')) {
        headers.set('x-vault-key', 'alpha-vault')
      }
      const routedReq = new Request(req, { headers })
      return worker.fetch(routedReq, {
        SPEC_VAULT: {
          idFromName: (name) => name,
          get: (id) => {
            if (id !== 'alpha-vault') {
              throw new Error(`Unexpected vault id: ${String(id)}`)
            }
            return { fetch: (r) => doVaultA.fetch(r) }
          },
        },
      })
    }

    // Invalid X-Vault-Key must return 400
    const badKeyRes = await worker.fetch(
      new Request('https://vault.workers.dev/v1/vault/health', {
        headers: { 'x-vault-key': '../bad key!' },
      }),
      {
        SPEC_VAULT: {
          idFromName: (n) => n,
          get: () => ({ fetch: (r) => doVaultA.fetch(r) }),
        },
      },
    )
    expect(badKeyRes.status).toBe(400)

    const wsA = makeTempDir('cf-ws-a-')
    const wsB = makeTempDir('cf-ws-b-')
    writeFileSync(join(wsA, 'guide.md'), '# CF DO Vault\n\n## Sec 1\n\nStored in R2 + DO.\n', 'utf8')

    process.env.CF_VAULT_TOKEN = 'cf-do-secret'
    const vaultA = await initSpecVault({ workspaceDir: wsA })
    openManagers.push(vaultA)
    await vaultA.addRemote({
      name: 'cf',
      kind: 'http',
      endpoint: 'https://vault.workers.dev',
      syncMode: 'push-on-commit',
      authEnvVar: 'CF_VAULT_TOKEN',
    })
    vaultA.registerTransport(
      new HttpSpecVaultRemoteTransport({
        remoteName: 'cf',
        endpoint: 'https://vault.workers.dev',
        authToken: 'cf-do-secret',
        fetchImpl: workerFetch,
      }),
    )

    const vaultB = await initSpecVault({ workspaceDir: wsB })
    openManagers.push(vaultB)
    await vaultB.addRemote({
      name: 'cf',
      kind: 'http',
      endpoint: 'https://vault.workers.dev',
      syncMode: 'push-on-commit',
      authEnvVar: 'CF_VAULT_TOKEN',
    })
    vaultB.registerTransport(
      new HttpSpecVaultRemoteTransport({
        remoteName: 'cf',
        endpoint: 'https://vault.workers.dev',
        authToken: 'cf-do-secret',
        fetchImpl: workerFetch,
      }),
    )

    const c1 = await vaultA.commitWorkspace({
      message: 'Push C1 to DO+R2',
      createdAt: '2026-12-10T07:00:00.000Z',
    })
    expect(c1.remoteOutcomes[0]?.status).toBe('synced')
    expect(r2A.keys().some((k) => k.startsWith('tenant-alpha/objects/b3/'))).toBe(true)

    const pullB = await vaultB.pull({ remote: 'cf', branch: 'main' })
    expect(pullB.status).toBe('fast-forwarded')
    expect(readFileSync(join(wsB, 'guide.md'), 'utf8')).toContain('Stored in R2 + DO.')

    // Advance A, then commit independently on B -> fail-closed CAS conflict
    writeFileSync(join(wsA, 'guide.md'), '# CF DO Vault\n\n## Sec 1\n\nUpdated by A.\n', 'utf8')
    const c2 = await vaultA.commitWorkspace({ message: 'A update', createdAt: '2026-12-10T07:01:00.000Z' })
    expect(c2.remoteOutcomes[0]?.status).toBe('synced')

    writeFileSync(join(wsB, 'guide.md'), '# CF DO Vault\n\n## Sec 1\n\nDiverged B.\n', 'utf8')
    const c3 = await vaultB.commitWorkspace({ message: 'B diverged', createdAt: '2026-12-10T07:02:00.000Z' })
    expect(c3.remoteOutcomes[0]?.status).toBe('conflict')
    expect((await doVaultA.store.getRef('heads/main'))?.commitId).toBe(c2.commit.commitId)

    delete process.env.CF_VAULT_TOKEN
    doVaultA.store.close()
    doA.close()
  })

  it('supports zero-R2 single-DB WebVaultSqliteDatabase + SqliteTableVaultBlobStorage', async () => {
    const webDb = new WebVaultSqliteDatabase(createMockWebSqlite())
    const blobs = new SqliteTableVaultBlobStorage(webDb)
    const store = new PortableSqliteSpecVaultStore({ db: webDb, blobs })

    try {
      const payload = new TextEncoder().encode('# Browser Offline Vault\n\nStored in SQLite BLOB.\n')
      const digest = await store.putBlob(payload)
      expect(digest).toMatch(/^b3:[0-9a-f]{64}$/)
      expect(await store.hasBlob(digest)).toBe(true)
      expect(new TextDecoder().decode((await store.getBlob(digest))!)).toContain('Stored in SQLite BLOB.')

      const cas1 = await store.updateRefCas({
        name: 'heads/main',
        kind: 'branch',
        commitId: digest,
        expectedCommitId: null,
      })
      expect(cas1.ok).toBe(true)
      const cas2 = await store.updateRefCas({
        name: 'heads/main',
        kind: 'branch',
        commitId: digest,
        expectedCommitId: null,
      })
      expect(cas2.ok).toBe(false)
      expect(cas2.errorCode).toBe('CAS_MISMATCH')
    } finally {
      store.close()
    }
  })

  it('projects character-bible Vault + TypeSpec IR into a Semantic Graph, performs reverse impact analysis, and syncs into live bun-graph-db', async () => {
    const tempWs = join(makeTempDir('cb-graph-'), 'character-bible')
    cpSync(CHARACTER_BIBLE_DIR, tempWs, {
      recursive: true,
      filter: (s) => {
        const b = basename(s)
        return b !== '.env' && !b.startsWith('.env.') && b !== '.change-manager' && b !== '.spec-vault'
      },
    })

    const vault = await initSpecVault({ workspaceDir: tempWs })
    openManagers.push(vault)
    const { commit, ir } = await vault.commitWorkspace({
      message: 'Character Bible baseline for semantic graph projection',
      tspEntrypoint: 'tsp/character-bible.tsp',
    })
    expect(ir).not.toBeNull()

    const fileContents: Record<string, string> = {}
    for (const f of commit.files) {
      if (f.kind !== 'markdown') continue
      const blob = await vault.store.getBlob(f.digest)
      if (blob) fileContents[f.path] = new TextDecoder().decode(blob)
    }

    const projection = projectVaultToSemanticGraph({ commit, ir, fileContents })
    expect(projection.nodes.some((n) => n.id === 'model:CharacterProfile')).toBe(true)
    expect(projection.nodes.some((n) => n.id === 'recipe:char-profile')).toBe(true)
    expect(projection.nodes.some((n) => n.id === 'recipe:char-relation')).toBe(true)
    expect(projection.nodes.some((n) => n.id === 'field:CharacterProfile.role')).toBe(true)

    const impactModel = analyzeVaultImpact(projection, 'model:CharacterProfile')
    expect(impactModel.targetExists).toBe(true)
    expect(impactModel.impactedRecipes).toContain('char-profile')
    expect(impactModel.impactedRecipes).toContain('char-relation')
    expect(impactModel.impactedFiles).toContain('docs/characters/act1-cast.md')
    expect(impactModel.impactedSections.length).toBeGreaterThanOrEqual(1)

    const impactField = analyzeVaultImpact(projection, 'field:CharacterProfile.role')
    expect(impactField.impactedModels).toContain('CharacterProfile')
    expect(impactField.impactedRecipes).toContain('char-profile')
    expect(impactField.impactedFiles).toContain('docs/characters/act1-cast.md')

    // CLI `oa-authoring vault graph --impact model:CharacterProfile --json`
    const cliGraphOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI_ENTRY,
          'vault',
          'graph',
          '--workspace',
          tempWs,
          '--impact',
          'model:CharacterProfile',
          '--json',
        ],
        { encoding: 'utf8' },
      ),
    ) as {
      ok: boolean
      projection: { nodes: unknown[]; edges: unknown[] }
      impact: { impactedRecipes: string[]; impactedFiles: string[] }
    }
    expect(cliGraphOut.ok).toBe(true)
    expect(cliGraphOut.projection.nodes.length).toBe(projection.nodes.length)
    expect(cliGraphOut.impact.impactedRecipes).toContain('char-profile')

    // Live sync into `bun-graph-db` HeadlessGraphDb over Node 26 SQLite
    const { createHeadlessGraphDb } = (await import(
      pathToFileURL(BUN_GRAPH_DB_CORE_DIST).href
    )) as {
      createHeadlessGraphDb: (opts: { database: unknown; databaseLabel?: string }) => Promise<{
        database: {
          query<TRow = unknown>(sql: string): { get(...params: unknown[]): TRow | null }
          run(sql: string, params?: readonly unknown[]): unknown
        }
        getTable: (id: string) => Promise<{ id: string; identifier: string } | null>
        createTable: (input: { identifier: string; description?: string }) => Promise<{
          table: { id: string; identifier: string }
        }>
        createNode: (input: {
          tableId: string
          content: string
          title?: string
          description?: string
          metadata?: Record<string, unknown>
        }) => Promise<{ node: { id: string } }>
        createRelation: (input: {
          tableId: string
          sourceNodeId: string
          targetNodeId: string
          relationTypeId: string
          properties?: Record<string, unknown> | null
        }) => Promise<unknown>
        searchNodes: (input: { tableId: string; query?: string; limit?: number }) => Promise<{
          nodes: Array<{ id: string; content: string; title: string | null }>
        }>
        traversal: {
          connectedNodes: (
            startNodeId: string,
            maxDepth?: number,
            direction?: 'OUTGOING' | 'INCOMING' | 'BOTH',
          ) => Promise<Array<{ id: string }>>
        }
        dispose: () => Promise<void>
      }>
    }

    const rawDb = new DatabaseSync(':memory:')
    const toStmt = (sql: string) => {
      const stmt = rawDb.prepare(sql)
      return {
        all: (...params: unknown[]) => stmt.all(...(params as never[])),
        get: (...params: unknown[]) => (stmt.get(...(params as never[])) ?? null) as unknown,
        run: (...params: unknown[]) => {
          const res = stmt.run(...(params as never[]))
          return { changes: Number(res.changes), lastInsertRowid: res.lastInsertRowid }
        },
        iterate: (...params: unknown[]) => stmt.iterate(...(params as never[])),
        finalize: () => {},
      }
    }
    const bunDbAdapter = {
      filename: ':memory:',
      driver: 'node-sqlite' as const,
      supportsFilePragmas: true,
      query: toStmt,
      prepare: toStmt,
      run: (sql: string, params: readonly unknown[] = []) => {
        const res = rawDb.prepare(sql).run(...(params as never[]))
        return { changes: Number(res.changes), lastInsertRowid: res.lastInsertRowid }
      },
      exec: (sql: string) => rawDb.exec(sql),
      transaction:
        <TArgs extends unknown[], TResult>(fn: (...args: TArgs) => TResult) =>
        (...args: TArgs): TResult => {
          rawDb.exec('BEGIN IMMEDIATE')
          try {
            const out = fn(...args)
            rawDb.exec('COMMIT')
            return out
          } catch (error) {
            rawDb.exec('ROLLBACK')
            throw error
          }
        },
      close: () => rawDb.close(),
    }

    const graphDb = await createHeadlessGraphDb({
      database: bunDbAdapter,
      databaseLabel: ':spec-vault-test:',
    })

    try {
      const syncResult = await syncVaultProjectionToGraphDb(graphDb, projection)
      expect(syncResult.createdNodes).toBe(projection.nodes.length)
      expect(syncResult.createdRelations).toBe(projection.edges.length)

      // Idempotent second sync should create 0 duplicates
      const resyncResult = await syncVaultProjectionToGraphDb(graphDb, projection)
      expect(resyncResult.createdNodes).toBe(0)
      expect(resyncResult.createdRelations).toBe(0)

      const found = await graphDb.searchNodes({
        tableId: syncResult.tableId,
        query: 'CharacterProfile',
        limit: 20,
      })
      expect(found.nodes.some((n) => n.content === 'model:CharacterProfile')).toBe(true)

      const charProfileNodeId = syncResult.nodeIdByKey['model:CharacterProfile']!
      const incomingDependents = await graphDb.traversal.connectedNodes(
        charProfileNodeId,
        4,
        'INCOMING',
      )
      const incomingIds = new Set(incomingDependents.map((n) => String(n.id)))
      expect(incomingIds.has(syncResult.nodeIdByKey['recipe:char-profile']!)).toBe(true)
      expect(incomingIds.has(syncResult.nodeIdByKey['recipe:char-relation']!)).toBe(true)
    } finally {
      await graphDb.dispose()
    }
  })

  it('ships pure zero-Node zero-Buffer ./vault-edge bundle and blocks path traversal across Zod/Store/Restore', async () => {
    const edgeBundlePath = join(PKG_ROOT, 'dist/vault-edge/edge.js')
    const bundleCode = readFileSync(edgeBundlePath, 'utf8')
    const imports = [...bundleCode.matchAll(/^import\b[^;\n]*?\bfrom\s+["']([^"']+)["']/gm)].map(
      (m) => m[1]!,
    )
    expect(Array.from(new Set(imports))).toEqual(['zod'])
    expect(bundleCode).not.toMatch(/\bnode:[a-z0-9_/-]+\b/)
    expect(bundleCode).not.toMatch(/\bBuffer\./)

    for (const unsafePath of ['../../escape.txt', '/etc/passwd', 'a\\b.md', 'C:/win.txt', './a.md', 'a//b.md']) {
      expect(() => assertSafeVaultRelPath(unsafePath)).toThrow(/UNSAFE_FILE_PATH/)
      const zodRes = VaultFileEntryZodSchema.safeParse({
        path: unsafePath,
        kind: 'other',
        digest: 'b3:' + '0'.repeat(64),
        size: 10,
      })
      expect(zodRes.success).toBe(false)
    }

    const store = new InMemorySpecVaultStore()
    await expect(
      store.putCommit({
        format: 'spec-vault-commit/v1',
        commitId: ('b3:' + 'a'.repeat(64)) as `b3:${string}`,
        branch: 'main',
        parents: [],
        message: 'malicious commit',
        createdAt: '2026-12-10T09:00:00.000Z',
        treeDigest: ('b3:' + 'b'.repeat(64)) as `b3:${string}`,
        files: [
          {
            path: '../../evil.txt',
            kind: 'other',
            digest: ('b3:' + 'c'.repeat(64)) as `b3:${string}`,
            size: 4,
          },
        ],
        provenance: { author: 'attacker', source: 'cli' },
        tags: [],
      }),
    ).rejects.toThrow()
  })
})
