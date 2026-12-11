import { z } from 'zod'
import {
  type AuthEngine,
  AuthPolicySpecZodSchema,
  buildAuthEngineFromPolicy,
  createAuthEngine,
  extractCredentialFromHeaders,
} from '@oa-sdk/auth-gateway/auth'
import type { AuthoringSpecIr } from '../compiler/ir.js'
import { assertSafeVaultRelPath } from './canonical.js'
import { createSpecVaultHttpHandler } from './remote.js'
import {
  DoVaultSqliteDatabase,
  R2VaultBlobStorage,
  SqliteTableVaultBlobStorage,
  type VaultBlobStoragePort,
  type VaultDoStorageLike,
  type VaultR2BucketLike,
  type VaultSqliteDatabase,
} from './storage-ports.js'
import {
  type Blake3Seal,
  type RapidHashV3,
  SPEC_VAULT_SYNC_PROTOCOL,
  type SpecVaultStore,
  type VaultCasRefResult,
  type VaultCommitRecord,
  VaultCommitRecordZodSchema,
  type VaultRefKind,
  type VaultRefRecord,
  type VaultSectionEntry,
  type VaultSectionMatch,
} from './types.js'

const TEXT_ENCODER = new TextEncoder()
const VALID_VAULT_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/
const ParentsSealListZodSchema = z.array(z.string().regex(/^b3:[0-9a-f]{64}$/))

function constantTimeEquals(a: string, b: string): boolean {
  const ab = TEXT_ENCODER.encode(a)
  const bb = TEXT_ENCODER.encode(b)
  const maxLen = Math.max(ab.length, bb.length)
  let diff = ab.length ^ bb.length
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0)
  }
  return diff === 0
}

function isSafeVaultKey(key: string): boolean {
  return (
    VALID_VAULT_KEY_RE.test(key) &&
    key !== '.' &&
    key !== '..' &&
    !key.includes('..')
  )
}

/**
 * 3-runtime portable `SpecVaultStore` built over `VaultSqliteDatabase` + `VaultBlobStoragePort`
 * (zero `node:*` imports — runs identically on Node 26, Cloudflare DO/R2, and Browser WASM).
 */
export class PortableSqliteSpecVaultStore implements SpecVaultStore {
  readonly protocolVersion = SPEC_VAULT_SYNC_PROTOCOL
  readonly db: VaultSqliteDatabase
  readonly blobs: VaultBlobStoragePort

  constructor(params: {
    readonly db: VaultSqliteDatabase
    readonly blobs: VaultBlobStoragePort
  }) {
    this.db = params.db
    this.blobs = params.blobs

    if (this.db.supportsFilePragmas !== false) {
      this.db.exec('PRAGMA busy_timeout = 5000')
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = NORMAL')
      this.db.exec('PRAGMA foreign_keys = ON')
    }

    const ddlStatements = [
      `CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS refs (
        name TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        commit_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS commits (
        commit_id TEXT PRIMARY KEY,
        branch TEXT NOT NULL,
        parents_json TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        tree_digest TEXT NOT NULL,
        ir_digest TEXT,
        record_json TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_commits_branch_time
        ON commits(branch, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS commit_files (
        commit_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        kind TEXT NOT NULL,
        digest TEXT NOT NULL,
        size INTEGER NOT NULL,
        doc_seal TEXT,
        PRIMARY KEY (commit_id, file_path)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_commit_files_digest
        ON commit_files(digest)`,
      `CREATE TABLE IF NOT EXISTS section_index (
        commit_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        section_id TEXT NOT NULL,
        section_title TEXT NOT NULL,
        section_hash TEXT NOT NULL,
        level INTEGER NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        byte_length INTEGER NOT NULL,
        PRIMARY KEY (commit_id, file_path, section_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_section_index_hash
        ON section_index(section_hash)`,
    ]
    for (const ddl of ddlStatements) {
      this.db.exec(ddl)
    }
  }

  close(): void {
    this.db.close?.()
  }

  hasBlob(digest: Blake3Seal): Promise<boolean> {
    return this.blobs.hasBlob(digest)
  }

  putBlob(bytes: Uint8Array, expectedDigest?: Blake3Seal): Promise<Blake3Seal> {
    return this.blobs.putBlob(bytes, expectedDigest)
  }

  getBlob(digest: Blake3Seal): Promise<Uint8Array | null> {
    return this.blobs.getBlob(digest)
  }

  listBlobDigests(): Promise<readonly Blake3Seal[]> {
    return this.blobs.listBlobDigests()
  }

  deleteBlob(digest: Blake3Seal): Promise<boolean> {
    return this.blobs.deleteBlob(digest)
  }

  statBlobSize(digest: Blake3Seal): Promise<number | null> {
    return this.blobs.statBlobSize(digest)
  }

  async putCommit(commit: VaultCommitRecord): Promise<void> {
    const parsed = VaultCommitRecordZodSchema.parse(commit) as VaultCommitRecord
    const runTx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO commits (
             commit_id, branch, parents_json, message, created_at, tree_digest, ir_digest, record_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          parsed.commitId,
          parsed.branch,
          JSON.stringify(parsed.parents),
          parsed.message,
          parsed.createdAt,
          parsed.treeDigest,
          parsed.irDigest ?? null,
          JSON.stringify(parsed),
        )

      const insertFileStmt = this.db.prepare(
        `INSERT OR IGNORE INTO commit_files (
           commit_id, file_path, kind, digest, size, doc_seal
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      const insertSectionStmt = this.db.prepare(
        `INSERT OR IGNORE INTO section_index (
           commit_id, file_path, section_id, section_title, section_hash, level, start_line, end_line, byte_length
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )

      for (const file of parsed.files) {
        assertSafeVaultRelPath(file.path)
        insertFileStmt.run(
          parsed.commitId,
          file.path,
          file.kind,
          file.digest,
          file.size,
          file.docSeal ?? null,
        )
        if (file.sections) {
          for (const sec of file.sections) {
            insertSectionStmt.run(
              parsed.commitId,
              file.path,
              sec.id,
              sec.title,
              sec.hash,
              sec.level,
              sec.startLine,
              sec.endLine,
              sec.byteLength,
            )
          }
        }
      }
    })
    runTx()
  }

  async getCommit(commitId: Blake3Seal): Promise<VaultCommitRecord | null> {
    const row = this.db
      .prepare<{ record_json: string }>('SELECT record_json FROM commits WHERE commit_id = ?')
      .get(commitId)
    if (!row) return null
    return VaultCommitRecordZodSchema.parse(JSON.parse(row.record_json)) as VaultCommitRecord
  }

  async deleteCommits(commitIds: readonly Blake3Seal[]): Promise<number> {
    if (commitIds.length === 0) return 0
    const runTx = this.db.transaction(() => {
      let removed = 0
      const delSections = this.db.prepare('DELETE FROM section_index WHERE commit_id = ?')
      const delFiles = this.db.prepare('DELETE FROM commit_files WHERE commit_id = ?')
      const delCommit = this.db.prepare('DELETE FROM commits WHERE commit_id = ?')
      for (const cid of commitIds) {
        delSections.run(cid)
        delFiles.run(cid)
        const info = delCommit.run(cid)
        if (info.changes > 0) removed += 1
      }
      return removed
    })
    return runTx()
  }

  async listCommits(options?: {
    readonly branch?: string | undefined
    readonly limit?: number | undefined
  }): Promise<readonly VaultCommitRecord[]> {
    const branch = options?.branch
    const limit = options?.limit ?? 100
    const rows = branch
      ? this.db
          .prepare<{ record_json: string }>(
            'SELECT record_json FROM commits WHERE branch = ? ORDER BY created_at DESC LIMIT ?',
          )
          .all(branch, limit)
      : this.db
          .prepare<{ record_json: string }>(
            'SELECT record_json FROM commits ORDER BY created_at DESC LIMIT ?',
          )
          .all(limit)
    return rows.map(
      (r) => VaultCommitRecordZodSchema.parse(JSON.parse(r.record_json)) as VaultCommitRecord,
    )
  }

  async getAncestors(commitId: Blake3Seal): Promise<readonly Blake3Seal[]> {
    const visited = new Set<Blake3Seal>()
    const order: Blake3Seal[] = []
    const queue: Blake3Seal[] = [commitId]
    const stmt = this.db.prepare<{ parents_json: string }>(
      'SELECT parents_json FROM commits WHERE commit_id = ?',
    )

    while (queue.length > 0) {
      const current = queue.shift()
      if (!current || visited.has(current)) continue
      const row = stmt.get(current)
      if (!row) continue
      visited.add(current)
      order.push(current)
      const parents = ParentsSealListZodSchema.parse(
        JSON.parse(row.parents_json),
      ) as Blake3Seal[]
      for (const parent of parents) {
        if (!visited.has(parent)) {
          queue.push(parent)
        }
      }
    }
    return order
  }

  async getRef(name: string): Promise<VaultRefRecord | null> {
    const row = this.db
      .prepare<{ name: string; kind: VaultRefKind; commit_id: Blake3Seal; updated_at: string }>(
        'SELECT name, kind, commit_id, updated_at FROM refs WHERE name = ?',
      )
      .get(name)
    if (!row) return null
    return {
      name: row.name,
      kind: row.kind,
      commitId: row.commit_id,
      updatedAt: row.updated_at,
    }
  }

  async listRefs(kind?: VaultRefKind): Promise<readonly VaultRefRecord[]> {
    const rows = kind
      ? this.db
          .prepare<{ name: string; kind: VaultRefKind; commit_id: Blake3Seal; updated_at: string }>(
            'SELECT name, kind, commit_id, updated_at FROM refs WHERE kind = ? ORDER BY name ASC',
          )
          .all(kind)
      : this.db
          .prepare<{ name: string; kind: VaultRefKind; commit_id: Blake3Seal; updated_at: string }>(
            'SELECT name, kind, commit_id, updated_at FROM refs ORDER BY name ASC',
          )
          .all()
    return rows.map((row) => ({
      name: row.name,
      kind: row.kind,
      commitId: row.commit_id,
      updatedAt: row.updated_at,
    }))
  }

  async updateRefCas(input: {
    readonly name: string
    readonly kind: VaultRefKind
    readonly commitId: Blake3Seal
    readonly expectedCommitId: Blake3Seal | null
  }): Promise<VaultCasRefResult> {
    const now = new Date().toISOString()
    const runTx = this.db.transaction((): VaultCasRefResult => {
      const existing = this.db
        .prepare<{ commit_id: Blake3Seal; kind: VaultRefKind }>(
          'SELECT commit_id, kind FROM refs WHERE name = ?',
        )
        .get(input.name)
      const currentCommitId = existing?.commit_id ?? null
      if (currentCommitId !== input.expectedCommitId) {
        return {
          ok: false,
          name: input.name,
          kind: existing?.kind ?? input.kind,
          previousCommitId: currentCommitId,
          commitId: currentCommitId ?? input.commitId,
          errorCode: 'CAS_MISMATCH',
        }
      }
      if (existing) {
        this.db
          .prepare('UPDATE refs SET kind = ?, commit_id = ?, updated_at = ? WHERE name = ?')
          .run(input.kind, input.commitId, now, input.name)
      } else {
        this.db
          .prepare('INSERT INTO refs (name, kind, commit_id, updated_at) VALUES (?, ?, ?, ?)')
          .run(input.name, input.kind, input.commitId, now)
      }
      return {
        ok: true,
        name: input.name,
        kind: input.kind,
        previousCommitId: currentCommitId,
        commitId: input.commitId,
      }
    })
    return runTx()
  }

  async deleteRef(name: string): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM refs WHERE name = ?').run(name)
    return res.changes > 0
  }

  async findSectionsByHash(hash: RapidHashV3): Promise<readonly VaultSectionMatch[]> {
    const rows = this.db
      .prepare<{
        commit_id: Blake3Seal
        branch: string
        created_at: string
        file_path: string
        section_id: string
        section_title: string
        section_hash: RapidHashV3
        level: number
        start_line: number
        end_line: number
        byte_length: number
      }>(
        `SELECT s.commit_id, c.branch, c.created_at, s.file_path,
                s.section_id, s.section_title, s.section_hash, s.level, s.start_line, s.end_line, s.byte_length
         FROM section_index s
         JOIN commits c ON c.commit_id = s.commit_id
         WHERE s.section_hash = ?
         ORDER BY c.created_at DESC`,
      )
      .all(hash)
    return rows.map((row) => ({
      commitId: row.commit_id,
      branch: row.branch,
      createdAt: row.created_at,
      filePath: row.file_path,
      section: {
        id: row.section_id,
        title: row.section_title,
        hash: row.section_hash,
        level: row.level,
        startLine: row.start_line,
        endLine: row.end_line,
        byteLength: row.byte_length,
      } satisfies VaultSectionEntry,
    }))
  }

  async getMeta(key: string): Promise<string | null> {
    const row = this.db
      .prepare<{ value: string }>('SELECT value FROM meta WHERE key = ?')
      .get(key)
    return row?.value ?? null
  }

  async setMeta(key: string, value: string): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value)
  }

  async putIrSnapshot(ir: AuthoringSpecIr, digest: Blake3Seal): Promise<void> {
    await this.blobs.putBlob(TEXT_ENCODER.encode(JSON.stringify(ir, null, 2)), digest)
  }
}

export interface CloudflareDurableObjectVaultOptions {
  readonly r2Bucket?: VaultR2BucketLike | undefined
  readonly r2KeyPrefix?: string | undefined
  readonly authToken?: string | undefined
  readonly auth?: AuthEngine | undefined
  readonly vaultKey?: string | undefined
}

export interface CloudflareDurableObjectVault {
  readonly store: PortableSqliteSpecVaultStore
  fetch(request: Request): Promise<Response>
}

/**
 * Creates a single-writer strong-consistency `spec-vault-sync/v1` Vault hosted inside
 * a Cloudflare Durable Object (`ctx.storage.sql`), optionally offloading blobs to Cloudflare R2.
 */
export function createCloudflareDurableObjectVault(
  storage: VaultDoStorageLike,
  options?: CloudflareDurableObjectVaultOptions,
): CloudflareDurableObjectVault {
  const db = new DoVaultSqliteDatabase(storage)
  const blobs: VaultBlobStoragePort = options?.r2Bucket
    ? new R2VaultBlobStorage(options.r2Bucket, { keyPrefix: options.r2KeyPrefix })
    : new SqliteTableVaultBlobStorage(db)
  const store = new PortableSqliteSpecVaultStore({ db, blobs })
  const handler = createSpecVaultHttpHandler(store, {
    ...(options?.auth !== undefined ? { auth: options.auth } : {}),
    ...(options?.authToken !== undefined ? { authToken: options.authToken } : {}),
    ...(options?.vaultKey !== undefined ? { vaultKey: options.vaultKey } : {}),
  })
  return {
    store,
    fetch: (request: Request) => handler(request),
  }
}

export interface CloudflareVaultDurableObjectNamespace {
  idFromName(name: string): unknown
  get(id: unknown): { fetch(request: Request): Promise<Response> }
}

export interface CloudflareVaultWorkerEnv {
  readonly SPEC_VAULT: CloudflareVaultDurableObjectNamespace
  readonly DEFAULT_VAULT_KEY?: string | undefined
  readonly VAULT_KEY_HEADER?: string | undefined
  readonly VAULT_TOKEN?: string | undefined
  /** Optional HMAC-SHA256 signing secret enabling `oa1.*` scoped & tenant-bound tokens at the edge. */
  readonly VAULT_SIGNING_SECRET?: string | undefined
  /** Optional `oa-auth-policy/v1` JSON string for declarative edge principal/tenant policies. */
  readonly VAULT_AUTH_POLICY_JSON?: string | undefined
}

export function createEdgeVaultAuthEngineFromEnv(
  env: {
    readonly VAULT_TOKEN?: string | undefined
    readonly VAULT_SIGNING_SECRET?: string | undefined
    readonly VAULT_AUTH_POLICY_JSON?: string | undefined
  },
): AuthEngine | undefined {
  const hasToken = env.VAULT_TOKEN !== undefined
  const hasSecret = Boolean(env.VAULT_SIGNING_SECRET?.trim())
  const hasPolicy = Boolean(env.VAULT_AUTH_POLICY_JSON?.trim())
  if (!hasToken && !hasSecret && !hasPolicy) {
    return undefined
  }

  if (hasPolicy) {
    const policy = AuthPolicySpecZodSchema.parse(JSON.parse(env.VAULT_AUTH_POLICY_JSON!))
    const stringEnv: Record<string, string | undefined> = {}
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === 'string') stringEnv[k] = v
    }
    return buildAuthEngineFromPolicy({
      policy,
      env: stringEnv,
      failOnMissingSecrets: true,
    })
  }

  const staticTokens =
    env.VAULT_TOKEN && env.VAULT_TOKEN.trim()
      ? [
          {
            token: env.VAULT_TOKEN,
            scheme: 'bearer' as const,
            principal: {
              id: 'edge:vault-token',
              roles: ['service'],
              scopes: ['*'],
              surfaces: ['vault' as const, 'gateway' as const],
            },
          },
        ]
      : []

  const signingKeys =
    env.VAULT_SIGNING_SECRET && env.VAULT_SIGNING_SECRET.trim()
      ? { default: env.VAULT_SIGNING_SECRET.trim() }
      : undefined

  return createAuthEngine({
    staticTokens,
    ...(signingKeys ? { signingKeys, defaultSigningKeyId: 'default' } : {}),
  })
}

/**
 * Cloudflare Worker router that maps incoming `spec-vault-sync/v1` HTTP requests to named
 * Durable Object vaults via `X-Vault-Key` (validated against `[A-Za-z0-9._-]{1,128}`, rejecting `.`/`..`).
 * Supports static Bearer `VAULT_TOKEN`, HMAC-SHA256 `oa1.*` tokens (`VAULT_SIGNING_SECRET`),
 * `VAULT_AUTH_POLICY_JSON`, or a custom `options.auth` `AuthEngine` — verifying auth AND tenant
 * (`allowVaultKeys`) BEFORE instantiating any Durable Object.
 */
export function createCloudflareVaultWorker(options?: {
  readonly defaultVaultKey?: string | undefined
  readonly vaultKeyHeader?: string | undefined
  readonly auth?: AuthEngine | undefined
}): {
  fetch(request: Request, env: CloudflareVaultWorkerEnv): Promise<Response>
} {
  return {
    async fetch(request: Request, env: CloudflareVaultWorkerEnv): Promise<Response> {
      const headerName =
        options?.vaultKeyHeader ?? env.VAULT_KEY_HEADER ?? 'x-vault-key'
      const rawKey =
        request.headers.get(headerName) ??
        options?.defaultVaultKey ??
        env.DEFAULT_VAULT_KEY ??
        'default'
      const trimmed = rawKey.trim()
      if (!isSafeVaultKey(trimmed)) {
        return new Response(
          JSON.stringify({
            error: 'INVALID_VAULT_KEY',
            detail: `Vault key must match ${VALID_VAULT_KEY_RE.source} and must not contain '..' or '.'`,
          }),
          {
            status: 400,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          },
        )
      }

      const engine = options?.auth ?? createEdgeVaultAuthEngineFromEnv(env)
      if (engine) {
        const credential = extractCredentialFromHeaders(request.headers)
        let reqPathname = '/'
        try {
          reqPathname = new URL(request.url).pathname
        } catch {
          reqPathname = '/'
        }
        const edgeVaultOp =
          request.method === 'GET' && reqPathname === '/v1/vault/health'
            ? ('health' as const)
            : request.method === 'POST' && reqPathname === '/v1/vault/objects/missing'
              ? ('read' as const)
              : request.method === 'POST' && reqPathname.startsWith('/v1/vault/refs/')
                ? ('cas-ref' as const)
                : request.method === 'GET'
                  ? ('read' as const)
                  : ('write' as const)
        const decision = await engine.authenticateAndAuthorize(credential, {
          surface: 'vault',
          action: `edge-route ${request.method} ${reqPathname}`,
          tenant: trimmed,
          vault: {
            operation: edgeVaultOp,
            vaultKey: trimmed,
          },
        })
        if (!decision.allowed) {
          const status = decision.httpStatus === 200 ? 403 : decision.httpStatus
          return new Response(
            JSON.stringify({
              error: decision.code ?? (status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN'),
              ...(decision.reason ? { detail: decision.reason } : {}),
              surface: 'vault',
            }),
            {
              status,
              headers: {
                'content-type': 'application/json; charset=utf-8',
                'x-spec-vault-protocol': SPEC_VAULT_SYNC_PROTOCOL,
                ...(status === 401 ? { 'www-authenticate': 'Bearer realm="spec-vault-edge"' } : {}),
              },
            },
          )
        }
      } else if (env.VAULT_TOKEN !== undefined) {
        const expected = env.VAULT_TOKEN
        const auth = request.headers.get('authorization') ?? ''
        if (!expected.trim() || !constantTimeEquals(auth, `Bearer ${expected}`)) {
          return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), {
            status: 401,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'x-spec-vault-protocol': SPEC_VAULT_SYNC_PROTOCOL,
            },
          })
        }
      }
      const id = env.SPEC_VAULT.idFromName(trimmed)
      const stub = env.SPEC_VAULT.get(id)
      return stub.fetch(request)
    },
  }
}
