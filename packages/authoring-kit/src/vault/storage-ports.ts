import { blake3Unkeyed, formatBlake3Seal } from '../hash-spec-v1-core.js'
import type { Blake3Seal } from './types.js'

export type VaultSqliteDriverKind =
  | 'node-sqlite'
  | 'cloudflare-do-sqlite'
  | 'web-sqlite'
  | 'custom'

export const VAULT_DEFAULT_MAX_BIND_PARAMS = 500
export const VAULT_DO_MAX_BIND_PARAMS = 90
export const VAULT_DO_HARD_PARAM_LIMIT = 100

export type VaultSqliteBindPrimitive = string | number | bigint | Uint8Array | null
export type VaultSqlitePrimitive = VaultSqliteBindPrimitive | boolean | undefined

export interface VaultSqliteRunResult {
  readonly changes: number
  readonly lastInsertRowid?: number | bigint | undefined
}

export interface VaultSqliteStatement<
  TRow = unknown,
  TParams extends readonly VaultSqlitePrimitive[] = readonly VaultSqlitePrimitive[],
> {
  all(...params: TParams): TRow[]
  get(...params: TParams): TRow | undefined
  run(...params: TParams): VaultSqliteRunResult
}

/**
 * 3-runtime portable synchronous SQLite database port (zero `node:*` dependencies):
 * supports Node 26 `node:sqlite`, Cloudflare Durable Object `ctx.storage.sql`, and Browser WASM (`sql.js`).
 */
export interface VaultSqliteDatabase {
  readonly driver: VaultSqliteDriverKind
  readonly maxBindParams?: number | undefined
  readonly supportsFilePragmas?: boolean | undefined
  prepare<
    TRow = unknown,
    TParams extends readonly VaultSqlitePrimitive[] = readonly VaultSqlitePrimitive[],
  >(
    sql: string,
  ): VaultSqliteStatement<TRow, TParams>
  exec(sql: string): void
  transaction<TArgs extends unknown[], TResult>(
    fn: (...args: TArgs) => TResult,
  ): (...args: TArgs) => TResult
  close?(): void
}

export function chunkBindValues<T>(values: readonly T[], chunkSize = VAULT_DO_MAX_BIND_PARAMS): T[][] {
  if (values.length === 0) return []
  const safeSize = Math.max(1, Math.floor(chunkSize))
  if (values.length <= safeSize) {
    return [values.slice()]
  }
  const chunks: T[][] = []
  for (let i = 0; i < values.length; i += safeSize) {
    chunks.push(values.slice(i, i + safeSize))
  }
  return chunks
}

/**
 * Minimal structural contract matching Cloudflare Durable Object `SqlStorageCursor`.
 */
export interface VaultDoSqlStorageCursor<TRow = Record<string, unknown>> extends Iterable<TRow> {
  toArray(): TRow[]
  readonly rowsRead?: number | undefined
  readonly rowsWritten?: number | undefined
}

/**
 * Minimal structural contract matching Cloudflare Durable Object `ctx.storage.sql`.
 */
export interface VaultDoSqlStorage {
  exec<TRow = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): VaultDoSqlStorageCursor<TRow>
}

/**
 * Minimal structural contract matching Cloudflare Durable Object `ctx.storage`.
 */
export interface VaultDoStorageLike {
  readonly sql: VaultDoSqlStorage
  transactionSync?<T>(callback: () => T): T
}

function normalizeDoBindings(params: readonly VaultSqlitePrimitive[]): VaultSqliteBindPrimitive[] {
  if (params.length > VAULT_DO_HARD_PARAM_LIMIT) {
    throw new Error(
      `Cloudflare Durable Object SQLite allows at most ${VAULT_DO_HARD_PARAM_LIMIT} bound parameters per query (received ${params.length}).`,
    )
  }
  return params.map((value) => {
    if (value === undefined || value === null) return null
    if (typeof value === 'boolean') return value ? 1 : 0
    return value
  })
}

/**
 * Zero-dependency `VaultSqliteDatabase` adapter over Cloudflare Durable Objects
 * (`ctx.storage.sql` / `ctx.storage.transactionSync`).
 */
export class DoVaultSqliteDatabase implements VaultSqliteDatabase {
  readonly driver: VaultSqliteDriverKind = 'cloudflare-do-sqlite'
  readonly maxBindParams = VAULT_DO_MAX_BIND_PARAMS
  readonly supportsFilePragmas = false
  private txDepth = 0

  constructor(private readonly storage: VaultDoStorageLike) {}

  prepare<
    TRow = unknown,
    TParams extends readonly VaultSqlitePrimitive[] = readonly VaultSqlitePrimitive[],
  >(sql: string): VaultSqliteStatement<TRow, TParams> {
    const storage = this.storage
    return {
      all(...params: TParams): TRow[] {
        const bindings = normalizeDoBindings(params)
        return storage.sql.exec<TRow>(sql, ...bindings).toArray()
      },
      get(...params: TParams): TRow | undefined {
        const bindings = normalizeDoBindings(params)
        const rows = storage.sql.exec<TRow>(sql, ...bindings).toArray()
        return rows.length > 0 ? rows[0] : undefined
      },
      run(...params: TParams): VaultSqliteRunResult {
        const bindings = normalizeDoBindings(params)
        const cursor = storage.sql.exec(sql, ...bindings)
        cursor.toArray()
        return {
          changes: cursor.rowsWritten ?? 0,
        }
      },
    }
  }

  exec(sql: string): void {
    const upper = sql.trim().toUpperCase()
    if (
      upper === 'BEGIN' ||
      upper === 'BEGIN IMMEDIATE' ||
      upper === 'COMMIT' ||
      upper === 'ROLLBACK'
    ) {
      // Durable Object SQLite handles transactions via `transactionSync`
      return
    }
    this.storage.sql.exec(sql).toArray()
  }

  transaction<TArgs extends unknown[], TResult>(
    fn: (...args: TArgs) => TResult,
  ): (...args: TArgs) => TResult {
    return (...args: TArgs): TResult => {
      if (this.txDepth === 0 && typeof this.storage.transactionSync === 'function') {
        this.txDepth += 1
        try {
          return this.storage.transactionSync(() => fn(...args))
        } finally {
          this.txDepth -= 1
        }
      }
      this.txDepth += 1
      try {
        return fn(...args)
      } finally {
        this.txDepth -= 1
      }
    }
  }
}

/**
 * Minimal structural interface compatible with Browser WASM SQLite (`sql.js` / `sqlite-wasm`).
 */
export interface VaultWebSqliteLike {
  exec(
    sql: string,
    params?: readonly VaultSqliteBindPrimitive[],
  ): Array<{ readonly columns: readonly string[]; readonly values: readonly (readonly unknown[])[] }>
  run(sql: string, params?: readonly VaultSqliteBindPrimitive[]): void
  getRowsModified?(): number
  close?(): void
}

/**
 * Zero-dependency `VaultSqliteDatabase` adapter for Browser WASM SQLite (`sql.js`).
 */
export class WebVaultSqliteDatabase implements VaultSqliteDatabase {
  readonly driver: VaultSqliteDriverKind = 'web-sqlite'
  readonly maxBindParams = VAULT_DEFAULT_MAX_BIND_PARAMS
  readonly supportsFilePragmas = false
  private txDepth = 0

  constructor(private readonly db: VaultWebSqliteLike) {}

  prepare<
    TRow = unknown,
    TParams extends readonly VaultSqlitePrimitive[] = readonly VaultSqlitePrimitive[],
  >(sql: string): VaultSqliteStatement<TRow, TParams> {
    const db = this.db
    const toBindings = (params: readonly VaultSqlitePrimitive[]): VaultSqliteBindPrimitive[] =>
      params.map((v) => {
        if (v === undefined || v === null) return null
        if (typeof v === 'boolean') return v ? 1 : 0
        return v
      })

    const queryRows = (params: readonly VaultSqlitePrimitive[]): TRow[] => {
      const resultSets = db.exec(sql, toBindings(params))
      if (resultSets.length === 0) return []
      const first = resultSets[0]!
      return first.values.map((row) => {
        const record: Record<string, unknown> = {}
        for (let i = 0; i < first.columns.length; i += 1) {
          record[first.columns[i]!] = row[i]
        }
        return record as TRow
      })
    }

    return {
      all(...params: TParams): TRow[] {
        return queryRows(params)
      },
      get(...params: TParams): TRow | undefined {
        return queryRows(params)[0]
      },
      run(...params: TParams): VaultSqliteRunResult {
        db.run(sql, toBindings(params))
        return {
          changes: db.getRowsModified ? db.getRowsModified() : 1,
        }
      },
    }
  }

  exec(sql: string): void {
    this.db.run(sql)
  }

  transaction<TArgs extends unknown[], TResult>(
    fn: (...args: TArgs) => TResult,
  ): (...args: TArgs) => TResult {
    return (...args: TArgs): TResult => {
      const isOuter = this.txDepth === 0
      this.txDepth += 1
      if (isOuter) {
        this.db.run('BEGIN IMMEDIATE')
      }
      try {
        const out = fn(...args)
        if (isOuter) {
          this.db.run('COMMIT')
        }
        return out
      } catch (error) {
        if (isOuter) {
          try {
            this.db.run('ROLLBACK')
          } catch {
            // ignore nested rollback errors
          }
        }
        throw error
      } finally {
        this.txDepth -= 1
      }
    }
  }

  close(): void {
    this.db.close?.()
  }
}

/**
 * Portable CAS Blob Storage port (`FS / R2 / SQLite / Memory`) using unkeyed BLAKE3 digests.
 */
export interface VaultBlobStoragePort {
  hasBlob(digest: Blake3Seal): Promise<boolean>
  putBlob(bytes: Uint8Array, expectedDigest?: Blake3Seal): Promise<Blake3Seal>
  getBlob(digest: Blake3Seal): Promise<Uint8Array | null>
  listBlobDigests(): Promise<readonly Blake3Seal[]>
  deleteBlob(digest: Blake3Seal): Promise<boolean>
  statBlobSize(digest: Blake3Seal): Promise<number | null>
}

function verifyAndDigestBlob(bytes: Uint8Array, expectedDigest?: Blake3Seal): Blake3Seal {
  const computed = formatBlake3Seal(blake3Unkeyed(bytes))
  if (expectedDigest !== undefined && expectedDigest !== computed) {
    throw new Error(`CAS integrity mismatch: expected ${expectedDigest}, got ${computed}`)
  }
  return computed
}

/**
 * In-memory `VaultBlobStoragePort` for unit tests and edge staging.
 */
export class MemoryVaultBlobStorage implements VaultBlobStoragePort {
  private readonly blobs = new Map<Blake3Seal, Uint8Array>()

  async hasBlob(digest: Blake3Seal): Promise<boolean> {
    return this.blobs.has(digest)
  }

  async putBlob(bytes: Uint8Array, expectedDigest?: Blake3Seal): Promise<Blake3Seal> {
    const digest = verifyAndDigestBlob(bytes, expectedDigest)
    if (!this.blobs.has(digest)) {
      this.blobs.set(digest, new Uint8Array(bytes))
    }
    return digest
  }

  async getBlob(digest: Blake3Seal): Promise<Uint8Array | null> {
    const hit = this.blobs.get(digest)
    return hit ? new Uint8Array(hit) : null
  }

  async listBlobDigests(): Promise<readonly Blake3Seal[]> {
    return Array.from(this.blobs.keys()).sort()
  }

  async deleteBlob(digest: Blake3Seal): Promise<boolean> {
    return this.blobs.delete(digest)
  }

  async statBlobSize(digest: Blake3Seal): Promise<number | null> {
    return this.blobs.get(digest)?.byteLength ?? null
  }
}

/**
 * Stores immutable CAS blobs directly inside a `cas_blobs` table in any `VaultSqliteDatabase`,
 * enabling zero-R2 single-database vaults in Browsers (WASM) or standalone Cloudflare DOs.
 */
export class SqliteTableVaultBlobStorage implements VaultBlobStoragePort {
  constructor(private readonly db: VaultSqliteDatabase) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cas_blobs (
        digest TEXT PRIMARY KEY,
        bytes BLOB NOT NULL,
        size INTEGER NOT NULL
      );
    `)
  }

  async hasBlob(digest: Blake3Seal): Promise<boolean> {
    const row = this.db
      .prepare<{ digest: string }>('SELECT digest FROM cas_blobs WHERE digest = ?')
      .get(digest)
    return row !== undefined
  }

  async putBlob(bytes: Uint8Array, expectedDigest?: Blake3Seal): Promise<Blake3Seal> {
    const digest = verifyAndDigestBlob(bytes, expectedDigest)
    this.db
      .prepare('INSERT OR IGNORE INTO cas_blobs (digest, bytes, size) VALUES (?, ?, ?)')
      .run(digest, new Uint8Array(bytes), bytes.byteLength)
    return digest
  }

  async getBlob(digest: Blake3Seal): Promise<Uint8Array | null> {
    const row = this.db
      .prepare<{ bytes: Uint8Array | ArrayBuffer }>('SELECT bytes FROM cas_blobs WHERE digest = ?')
      .get(digest)
    if (!row) return null
    return row.bytes instanceof Uint8Array
      ? new Uint8Array(row.bytes)
      : new Uint8Array(row.bytes)
  }

  async listBlobDigests(): Promise<readonly Blake3Seal[]> {
    const rows = this.db
      .prepare<{ digest: Blake3Seal }>('SELECT digest FROM cas_blobs ORDER BY digest ASC')
      .all()
    return rows.map((r) => r.digest)
  }

  async deleteBlob(digest: Blake3Seal): Promise<boolean> {
    const res = this.db.prepare('DELETE FROM cas_blobs WHERE digest = ?').run(digest)
    return res.changes > 0
  }

  async statBlobSize(digest: Blake3Seal): Promise<number | null> {
    const row = this.db
      .prepare<{ size: number }>('SELECT size FROM cas_blobs WHERE digest = ?')
      .get(digest)
    return row ? row.size : null
  }
}

export interface VaultR2ObjectBodyLike {
  arrayBuffer(): Promise<ArrayBuffer>
  readonly size?: number | undefined
  readonly customMetadata?: Record<string, string> | undefined
}

export interface VaultR2ListObjectLike {
  readonly key: string
  readonly size?: number | undefined
}

export interface VaultR2BucketLike {
  head?(key: string): Promise<{ readonly size?: number | undefined } | null>
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | string,
    options?: { readonly customMetadata?: Record<string, string> | undefined },
  ): Promise<unknown>
  get(key: string): Promise<VaultR2ObjectBodyLike | null>
  delete(keys: string | readonly string[]): Promise<void>
  list(options?: {
    readonly prefix?: string | undefined
    readonly cursor?: string | undefined
  }): Promise<{
    readonly objects: readonly VaultR2ListObjectLike[]
    readonly truncated?: boolean | undefined
    readonly cursor?: string | undefined
  }>
}

/**
 * Cloudflare R2 bucket CAS adapter using `<prefix>objects/b3/<2>/<64>` keys.
 */
export class R2VaultBlobStorage implements VaultBlobStoragePort {
  private readonly prefix: string

  constructor(
    private readonly bucket: VaultR2BucketLike,
    options?: { readonly keyPrefix?: string | undefined },
  ) {
    const raw = options?.keyPrefix?.trim() ?? ''
    this.prefix = raw && !raw.endsWith('/') ? `${raw}/` : raw
  }

  private blobKey(digest: Blake3Seal): string {
    const hex = digest.startsWith('b3:') ? digest.slice(3) : digest
    if (!/^[0-9a-f]{64}$/.test(hex)) {
      throw new Error(`Invalid BLAKE3 digest format: ${digest}`)
    }
    return `${this.prefix}objects/b3/${hex.slice(0, 2)}/${hex}`
  }

  async hasBlob(digest: Blake3Seal): Promise<boolean> {
    const key = this.blobKey(digest)
    if (typeof this.bucket.head === 'function') {
      return (await this.bucket.head(key)) !== null
    }
    return (await this.bucket.get(key)) !== null
  }

  async putBlob(bytes: Uint8Array, expectedDigest?: Blake3Seal): Promise<Blake3Seal> {
    const digest = verifyAndDigestBlob(bytes, expectedDigest)
    const key = this.blobKey(digest)
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    await this.bucket.put(key, copy.buffer, {
      customMetadata: { digest },
    })
    return digest
  }

  async getBlob(digest: Blake3Seal): Promise<Uint8Array | null> {
    const obj = await this.bucket.get(this.blobKey(digest))
    if (!obj) return null
    return new Uint8Array(await obj.arrayBuffer())
  }

  async listBlobDigests(): Promise<readonly Blake3Seal[]> {
    const digests: Blake3Seal[] = []
    let cursor: string | undefined
    const listPrefix = `${this.prefix}objects/b3/`
    do {
      const page = await this.bucket.list({
        prefix: listPrefix,
        ...(cursor ? { cursor } : {}),
      })
      for (const obj of page.objects) {
        const lastSegment = obj.key.split('/').pop()
        if (lastSegment && /^[0-9a-f]{64}$/.test(lastSegment)) {
          digests.push(`b3:${lastSegment}`)
        }
      }
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    digests.sort()
    return digests
  }

  async deleteBlob(digest: Blake3Seal): Promise<boolean> {
    const key = this.blobKey(digest)
    const existed = await this.hasBlob(digest)
    if (!existed) return false
    await this.bucket.delete(key)
    return true
  }

  async statBlobSize(digest: Blake3Seal): Promise<number | null> {
    const key = this.blobKey(digest)
    if (typeof this.bucket.head === 'function') {
      const meta = await this.bucket.head(key)
      return meta?.size ?? null
    }
    const obj = await this.bucket.get(key)
    return obj?.size ?? null
  }
}
