import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { DatabaseSync as NodeDatabaseSync, SQLInputValue } from 'node:sqlite'
import { z } from 'zod'

const ParentsSealListZodSchema = z.array(z.string().regex(/^b3:[0-9a-f]{64}$/))

function toNodeSqlInputs(params: readonly VaultSqlitePrimitive[]): SQLInputValue[] {
  return params.map((value): SQLInputValue => {
    if (value === undefined) return null
    if (typeof value === 'boolean') return value ? 1 : 0
    return value
  })
}

const nodeRequire = createRequire(import.meta.url)
const { DatabaseSync } = nodeRequire('node:sqlite') as {
  DatabaseSync: typeof NodeDatabaseSync
}
import type { AuthoringSpecIr } from '../compiler/ir.js'
import { blake3Unkeyed, formatBlake3Seal } from '../hash-spec-v1-core.js'
import { assertSafeVaultRelPath } from './canonical.js'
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
import type {
  VaultBlobStoragePort,
  VaultSqliteDatabase,
  VaultSqliteDriverKind,
  VaultSqlitePrimitive,
  VaultSqliteRunResult,
  VaultSqliteStatement,
} from './storage-ports.js'
import { VAULT_DEFAULT_MAX_BIND_PARAMS } from './storage-ports.js'

/**
 * Node 26 built-in `node:sqlite` (`DatabaseSync`) adapter implementing portable `VaultSqliteDatabase`.
 */
export class NodeVaultSqliteDatabase implements VaultSqliteDatabase {
  readonly driver: VaultSqliteDriverKind = 'node-sqlite'
  readonly maxBindParams = VAULT_DEFAULT_MAX_BIND_PARAMS
  readonly supportsFilePragmas = true
  private readonly db: NodeDatabaseSync
  private closed = false
  private txDepth = 0

  constructor(dbPath: string) {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
    this.db = new DatabaseSync(dbPath)
  }

  prepare<
    TRow = unknown,
    TParams extends readonly VaultSqlitePrimitive[] = readonly VaultSqlitePrimitive[],
  >(sql: string): VaultSqliteStatement<TRow, TParams> {
    const stmt = this.db.prepare(sql)
    return {
      all(...params: TParams): TRow[] {
        return stmt.all(...toNodeSqlInputs(params)) as TRow[]
      },
      get(...params: TParams): TRow | undefined {
        return stmt.get(...toNodeSqlInputs(params)) as TRow | undefined
      },
      run(...params: TParams): VaultSqliteRunResult {
        const res = stmt.run(...toNodeSqlInputs(params))
        return {
          changes: Number(res.changes),
          lastInsertRowid: res.lastInsertRowid,
        }
      },
    }
  }

  exec(sql: string): void {
    this.db.exec(sql)
  }

  transaction<TArgs extends unknown[], TResult>(
    fn: (...args: TArgs) => TResult,
  ): (...args: TArgs) => TResult {
    return (...args: TArgs): TResult => {
      const isOuter = this.txDepth === 0
      if (isOuter) {
        this.db.exec('BEGIN IMMEDIATE')
      }
      this.txDepth += 1
      try {
        const out = fn(...args)
        this.txDepth -= 1
        if (isOuter) {
          this.db.exec('COMMIT')
        }
        return out
      } catch (error) {
        this.txDepth -= 1
        if (isOuter) {
          try {
            this.db.exec('ROLLBACK')
          } catch {
            // Preserve root error if SQLite already rolled back the transaction
          }
        }
        throw error
      }
    }
  }

  close(): void {
    if (!this.closed) {
      this.closed = true
      this.db.close()
    }
  }
}

/**
 * Atomic sharded filesystem CAS (`objects/b3/<2>/<64>`) implementing `VaultBlobStoragePort`.
 */
export class FsVaultBlobStorage implements VaultBlobStoragePort {
  readonly objectsDir: string

  constructor(objectsDir: string) {
    this.objectsDir = path.resolve(objectsDir)
    mkdirSync(this.objectsDir, { recursive: true })
  }

  private blobPath(digest: Blake3Seal): string {
    const { hex, shard } = splitB3Digest(digest)
    return path.join(this.objectsDir, shard, hex)
  }

  async hasBlob(digest: Blake3Seal): Promise<boolean> {
    return existsSync(this.blobPath(digest))
  }

  async putBlob(bytes: Uint8Array, expectedDigest?: Blake3Seal): Promise<Blake3Seal> {
    const computed = formatBlake3Seal(blake3Unkeyed(bytes))
    if (expectedDigest !== undefined && expectedDigest !== computed) {
      throw new Error(`CAS integrity mismatch: expected ${expectedDigest}, got ${computed}`)
    }
    const target = this.blobPath(computed)
    if (existsSync(target)) {
      return computed
    }
    mkdirSync(path.dirname(target), { recursive: true })
    const tmpPath = `${target}.tmp-${randomUUID()}`
    writeFileSync(tmpPath, bytes)
    renameSync(tmpPath, target)
    return computed
  }

  async getBlob(digest: Blake3Seal): Promise<Uint8Array | null> {
    const target = this.blobPath(digest)
    if (!existsSync(target)) return null
    return new Uint8Array(readFileSync(target))
  }

  async statBlobSize(digest: Blake3Seal): Promise<number | null> {
    const target = this.blobPath(digest)
    if (!existsSync(target)) return null
    return statSync(target).size
  }

  async deleteBlob(digest: Blake3Seal): Promise<boolean> {
    const target = this.blobPath(digest)
    if (!existsSync(target)) return false
    unlinkSync(target)
    return true
  }

  async listBlobDigests(): Promise<readonly Blake3Seal[]> {
    if (!existsSync(this.objectsDir)) return []
    const digests: Blake3Seal[] = []
    for (const shardEntry of readdirSync(this.objectsDir, { withFileTypes: true })) {
      if (!shardEntry.isDirectory() || !/^[0-9a-f]{2}$/.test(shardEntry.name)) continue
      const shardPath = path.join(this.objectsDir, shardEntry.name)
      for (const fileEntry of readdirSync(shardPath, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !/^[0-9a-f]{64}$/.test(fileEntry.name)) continue
        digests.push(`b3:${fileEntry.name}`)
      }
    }
    digests.sort()
    return digests
  }
}

const B3_RE = /^b3:([0-9a-f]{64})$/

function splitB3Digest(digest: Blake3Seal): { readonly hex: string; readonly shard: string } {
  const match = B3_RE.exec(digest)
  if (!match || !match[1]) {
    throw new Error(`Invalid BLAKE3 digest format: ${digest}`)
  }
  const hex = match[1]
  return { hex, shard: hex.slice(0, 2) }
}

/**
 * Local-first `SpecVaultStore` backed by built-in `node:sqlite` (`DatabaseSync` WAL mode)
 * and sharded immutable BLAKE3 CAS blobs (`objects/b3/<2>/<64>`).
 */
export class LocalSpecVaultStore implements SpecVaultStore {
  readonly protocolVersion = SPEC_VAULT_SYNC_PROTOCOL
  readonly vaultDir: string
  readonly objectsDir: string
  readonly dbPath: string
  private readonly db: NodeDatabaseSync
  private closed = false

  constructor(vaultDir: string) {
    this.vaultDir = path.resolve(vaultDir)
    this.objectsDir = path.join(this.vaultDir, 'objects', 'b3')
    this.dbPath = path.join(this.vaultDir, 'vault.sqlite')

    mkdirSync(this.objectsDir, { recursive: true })
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS refs (
        name TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        commit_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS commits (
        commit_id TEXT PRIMARY KEY,
        branch TEXT NOT NULL,
        parents_json TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        tree_digest TEXT NOT NULL,
        ir_digest TEXT,
        record_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_commits_branch_time
        ON commits(branch, created_at DESC);

      CREATE TABLE IF NOT EXISTS commit_files (
        commit_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        kind TEXT NOT NULL,
        digest TEXT NOT NULL,
        size INTEGER NOT NULL,
        doc_seal TEXT,
        PRIMARY KEY (commit_id, file_path)
      );

      CREATE INDEX IF NOT EXISTS idx_commit_files_digest
        ON commit_files(digest);

      CREATE TABLE IF NOT EXISTS section_index (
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
      );

      CREATE INDEX IF NOT EXISTS idx_section_index_hash
        ON section_index(section_hash);
    `)
  }

  close(): void {
    if (!this.closed) {
      this.closed = true
      this.db.close()
    }
  }

  private blobPath(digest: Blake3Seal): string {
    const { hex, shard } = splitB3Digest(digest)
    return path.join(this.objectsDir, shard, hex)
  }

  async hasBlob(digest: Blake3Seal): Promise<boolean> {
    return existsSync(this.blobPath(digest))
  }

  async putBlob(bytes: Uint8Array, expectedDigest?: Blake3Seal): Promise<Blake3Seal> {
    const computed = formatBlake3Seal(blake3Unkeyed(bytes))
    if (expectedDigest !== undefined && expectedDigest !== computed) {
      throw new Error(
        `CAS integrity mismatch: expected ${expectedDigest}, got ${computed}`,
      )
    }
    const target = this.blobPath(computed)
    if (existsSync(target)) {
      return computed
    }
    mkdirSync(path.dirname(target), { recursive: true })
    const tmpPath = `${target}.tmp-${randomUUID()}`
    writeFileSync(tmpPath, bytes)
    renameSync(tmpPath, target)
    return computed
  }

  async getBlob(digest: Blake3Seal): Promise<Uint8Array | null> {
    const target = this.blobPath(digest)
    if (!existsSync(target)) {
      return null
    }
    return new Uint8Array(readFileSync(target))
  }

  async statBlobSize(digest: Blake3Seal): Promise<number | null> {
    const target = this.blobPath(digest)
    if (!existsSync(target)) {
      return null
    }
    return statSync(target).size
  }

  async deleteBlob(digest: Blake3Seal): Promise<boolean> {
    const target = this.blobPath(digest)
    if (!existsSync(target)) {
      return false
    }
    unlinkSync(target)
    return true
  }

  async listBlobDigests(): Promise<readonly Blake3Seal[]> {
    if (!existsSync(this.objectsDir)) {
      return []
    }
    const digests: Blake3Seal[] = []
    for (const shardEntry of readdirSync(this.objectsDir, { withFileTypes: true })) {
      if (!shardEntry.isDirectory() || !/^[0-9a-f]{2}$/.test(shardEntry.name)) continue
      const shardPath = path.join(this.objectsDir, shardEntry.name)
      for (const fileEntry of readdirSync(shardPath, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !/^[0-9a-f]{64}$/.test(fileEntry.name)) continue
        digests.push(`b3:${fileEntry.name}`)
      }
    }
    digests.sort()
    return digests
  }

  async putCommit(commit: VaultCommitRecord): Promise<void> {
    const parsed = VaultCommitRecordZodSchema.parse(commit) as VaultCommitRecord
    this.db.exec('BEGIN IMMEDIATE')
    try {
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

      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Preserve root error
      }
      throw error
    }
  }

  async getCommit(commitId: Blake3Seal): Promise<VaultCommitRecord | null> {
    const row = this.db
      .prepare('SELECT record_json FROM commits WHERE commit_id = ?')
      .get(commitId) as { record_json: string } | undefined
    if (!row) return null
    return VaultCommitRecordZodSchema.parse(JSON.parse(row.record_json)) as VaultCommitRecord
  }

  async deleteCommits(commitIds: readonly Blake3Seal[]): Promise<number> {
    if (commitIds.length === 0) return 0
    let removed = 0
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const delSections = this.db.prepare('DELETE FROM section_index WHERE commit_id = ?')
      const delFiles = this.db.prepare('DELETE FROM commit_files WHERE commit_id = ?')
      const delCommit = this.db.prepare('DELETE FROM commits WHERE commit_id = ?')
      for (const cid of commitIds) {
        delSections.run(cid)
        delFiles.run(cid)
        const info = delCommit.run(cid)
        if (info.changes > 0) removed += 1
      }
      this.db.exec('COMMIT')
      return removed
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Preserve root error
      }
      throw error
    }
  }

  async listCommits(options?: {
    readonly branch?: string | undefined
    readonly limit?: number | undefined
  }): Promise<readonly VaultCommitRecord[]> {
    const branch = options?.branch
    const limit = options?.limit ?? 100
    const rows = (
      branch
        ? this.db
            .prepare(
              'SELECT record_json FROM commits WHERE branch = ? ORDER BY created_at DESC LIMIT ?',
            )
            .all(branch, limit)
        : this.db
            .prepare('SELECT record_json FROM commits ORDER BY created_at DESC LIMIT ?')
            .all(limit)
    ) as Array<{ record_json: string }>
    return rows.map(
      (r) => VaultCommitRecordZodSchema.parse(JSON.parse(r.record_json)) as VaultCommitRecord,
    )
  }

  async getAncestors(commitId: Blake3Seal): Promise<readonly Blake3Seal[]> {
    const visited = new Set<Blake3Seal>()
    const order: Blake3Seal[] = []
    const queue: Blake3Seal[] = [commitId]
    const stmt = this.db.prepare('SELECT parents_json FROM commits WHERE commit_id = ?')

    while (queue.length > 0) {
      const current = queue.shift()
      if (!current || visited.has(current)) continue
      const row = stmt.get(current) as { parents_json: string } | undefined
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
      .prepare('SELECT name, kind, commit_id, updated_at FROM refs WHERE name = ?')
      .get(name) as
      | { name: string; kind: VaultRefKind; commit_id: Blake3Seal; updated_at: string }
      | undefined
    if (!row) return null
    return {
      name: row.name,
      kind: row.kind,
      commitId: row.commit_id,
      updatedAt: row.updated_at,
    }
  }

  async listRefs(kind?: VaultRefKind): Promise<readonly VaultRefRecord[]> {
    const rows = (
      kind
        ? this.db
            .prepare(
              'SELECT name, kind, commit_id, updated_at FROM refs WHERE kind = ? ORDER BY name ASC',
            )
            .all(kind)
        : this.db
            .prepare('SELECT name, kind, commit_id, updated_at FROM refs ORDER BY name ASC')
            .all()
    ) as Array<{ name: string; kind: VaultRefKind; commit_id: Blake3Seal; updated_at: string }>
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
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.db
        .prepare('SELECT commit_id, kind FROM refs WHERE name = ?')
        .get(input.name) as { commit_id: Blake3Seal; kind: VaultRefKind } | undefined

      const currentCommitId = existing?.commit_id ?? null
      if (currentCommitId !== input.expectedCommitId) {
        this.db.exec('ROLLBACK')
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
      this.db.exec('COMMIT')
      return {
        ok: true,
        name: input.name,
        kind: input.kind,
        previousCommitId: currentCommitId,
        commitId: input.commitId,
      }
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Preserve root error
      }
      throw error
    }
  }

  async deleteRef(name: string): Promise<boolean> {
    const info = this.db.prepare('DELETE FROM refs WHERE name = ?').run(name)
    return info.changes > 0
  }

  async findSectionsByHash(hash: RapidHashV3): Promise<readonly VaultSectionMatch[]> {
    const rows = this.db
      .prepare(
        `SELECT s.commit_id, c.branch, c.created_at, s.file_path,
                s.section_id, s.section_title, s.section_hash, s.level, s.start_line, s.end_line, s.byte_length
         FROM section_index s
         JOIN commits c ON c.commit_id = s.commit_id
         WHERE s.section_hash = ?
         ORDER BY c.created_at DESC`,
      )
      .all(hash) as Array<{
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
    }>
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
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(key) as { value: string } | undefined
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
    const bytes = new TextEncoder().encode(JSON.stringify(ir, null, 2))
    await this.putBlob(bytes, digest)
  }
}

/**
 * Dependency-free in-memory `SpecVaultStore` suitable for Worker/Edge tests,
 * remote mock servers, and fast unit tests.
 */
export class InMemorySpecVaultStore implements SpecVaultStore {
  readonly protocolVersion = SPEC_VAULT_SYNC_PROTOCOL
  private readonly blobs = new Map<Blake3Seal, Uint8Array>()
  private readonly commits = new Map<Blake3Seal, VaultCommitRecord>()
  private readonly refs = new Map<string, VaultRefRecord>()
  private readonly meta = new Map<string, string>()

  close(): void {
    // No persistent resources
  }

  async hasBlob(digest: Blake3Seal): Promise<boolean> {
    return this.blobs.has(digest)
  }

  async putBlob(bytes: Uint8Array, expectedDigest?: Blake3Seal): Promise<Blake3Seal> {
    const computed = formatBlake3Seal(blake3Unkeyed(bytes))
    if (expectedDigest !== undefined && expectedDigest !== computed) {
      throw new Error(
        `CAS integrity mismatch: expected ${expectedDigest}, got ${computed}`,
      )
    }
    if (!this.blobs.has(computed)) {
      this.blobs.set(computed, new Uint8Array(bytes))
    }
    return computed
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
    const hit = this.blobs.get(digest)
    return hit ? hit.byteLength : null
  }

  async putCommit(commit: VaultCommitRecord): Promise<void> {
    const parsed = VaultCommitRecordZodSchema.parse(commit) as VaultCommitRecord
    for (const file of parsed.files) {
      assertSafeVaultRelPath(file.path)
    }
    if (!this.commits.has(parsed.commitId)) {
      this.commits.set(parsed.commitId, parsed)
    }
  }

  async getCommit(commitId: Blake3Seal): Promise<VaultCommitRecord | null> {
    return this.commits.get(commitId) ?? null
  }

  async deleteCommits(commitIds: readonly Blake3Seal[]): Promise<number> {
    let removed = 0
    for (const cid of commitIds) {
      if (this.commits.delete(cid)) removed += 1
    }
    return removed
  }

  async listCommits(options?: {
    readonly branch?: string | undefined
    readonly limit?: number | undefined
  }): Promise<readonly VaultCommitRecord[]> {
    const limit = options?.limit ?? 100
    const all = Array.from(this.commits.values())
      .filter((c) => !options?.branch || c.branch === options.branch)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return all.slice(0, limit)
  }

  async getAncestors(commitId: Blake3Seal): Promise<readonly Blake3Seal[]> {
    const visited = new Set<Blake3Seal>()
    const order: Blake3Seal[] = []
    const queue: Blake3Seal[] = [commitId]
    while (queue.length > 0) {
      const current = queue.shift()
      if (!current || visited.has(current)) continue
      const commit = this.commits.get(current)
      if (!commit) continue
      visited.add(current)
      order.push(current)
      for (const parent of commit.parents) {
        if (!visited.has(parent)) {
          queue.push(parent)
        }
      }
    }
    return order
  }

  async getRef(name: string): Promise<VaultRefRecord | null> {
    return this.refs.get(name) ?? null
  }

  async listRefs(kind?: VaultRefKind): Promise<readonly VaultRefRecord[]> {
    return Array.from(this.refs.values())
      .filter((r) => !kind || r.kind === kind)
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  async updateRefCas(input: {
    readonly name: string
    readonly kind: VaultRefKind
    readonly commitId: Blake3Seal
    readonly expectedCommitId: Blake3Seal | null
  }): Promise<VaultCasRefResult> {
    const existing = this.refs.get(input.name)
    const currentCommitId = existing?.commitId ?? null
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
    this.refs.set(input.name, {
      name: input.name,
      kind: input.kind,
      commitId: input.commitId,
      updatedAt: new Date().toISOString(),
    })
    return {
      ok: true,
      name: input.name,
      kind: input.kind,
      previousCommitId: currentCommitId,
      commitId: input.commitId,
    }
  }

  async deleteRef(name: string): Promise<boolean> {
    return this.refs.delete(name)
  }

  async findSectionsByHash(hash: RapidHashV3): Promise<readonly VaultSectionMatch[]> {
    const matches: VaultSectionMatch[] = []
    for (const commit of this.commits.values()) {
      for (const file of commit.files) {
        for (const sec of file.sections ?? []) {
          if (sec.hash === hash) {
            matches.push({
              commitId: commit.commitId,
              branch: commit.branch,
              createdAt: commit.createdAt,
              filePath: file.path,
              section: sec,
            })
          }
        }
      }
    }
    return matches.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async getMeta(key: string): Promise<string | null> {
    return this.meta.get(key) ?? null
  }

  async setMeta(key: string, value: string): Promise<void> {
    this.meta.set(key, value)
  }
}
