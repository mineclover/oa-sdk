/**
 * Persistent Storage Backend for Operational Studio (`LibSQLStore` + `node:sqlite`).
 *
 * Implements the Two-Store Locking Rule (Zero `SQLITE_BUSY`):
 *  - Mastra's `MastraCompositeStore` (`workflows`, `memory`, etc.) uses `LibSQLStore` on `file:<absPath>`.
 *  - The Studio run index (`studio_runs` table) uses Node's built-in `node:sqlite` (`DatabaseSync`)
 *    on a dedicated companion file `<absPath>.studio.db` with `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;`.
 *  - Never opens the exact same `.db` file concurrently from both engines.
 *  - When `storagePath` is omitted or `':memory:'`, uses `InMemoryStore` + an in-memory `Map`.
 */

import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { InMemoryStore, type MastraCompositeStore } from '@mastra/core/storage'
import { LibSQLStore } from '@mastra/libsql'

export type StudioPersistedRunKind = 'author' | 'recipe' | 'procedure-stage' | 'procedure-dag'

export interface StudioPersistedRunRecord {
  readonly runId: string
  readonly runKind: StudioPersistedRunKind
  readonly status: 'running' | 'suspended' | 'completed' | 'rejected' | 'failed'
  readonly workspace: string
  readonly targetId?: string
  readonly blueprintId?: string
  readonly stageId?: string
  readonly workflowId: string
  readonly strata?: readonly (readonly string[])[]
  readonly suspendedStepPath?: readonly string[]
  readonly suspendPayload?: unknown
  readonly finalResult?: unknown
  readonly error?: string
  readonly stagedDir?: string
  readonly tempRoot?: string
  readonly vaultDraftCommitId?: string
  readonly vaultDraftBranch?: string
  readonly contextSnapshot?: Record<string, unknown>
  readonly createdAt: string
  readonly updatedAt: string
}

export interface StudioStorageBackend {
  readonly storagePath: string
  readonly isPersistent: boolean
  readonly mastraStore: MastraCompositeStore
  init(): Promise<void>
  upsertRun(record: StudioPersistedRunRecord): Promise<void>
  getRun(runId: string): Promise<StudioPersistedRunRecord | null>
  listRuns(filter?: {
    readonly runKind?: StudioPersistedRunKind
    readonly status?: StudioPersistedRunRecord['status']
  }): Promise<readonly StudioPersistedRunRecord[]>
  deleteRun(runId: string): Promise<void>
  close(): Promise<void>
}

export interface CreateStudioStorageOptions {
  /** Path to SQLite file (e.g. `.studio/studio.db`) or `':memory:'` (default when omitted). */
  readonly storagePath?: string
  readonly id?: string
}

interface StudioRunRow {
  run_id: string
  run_kind: string
  status: string
  workspace: string
  target_id: string | null
  blueprint_id: string | null
  stage_id: string | null
  workflow_id: string
  strata_json: string | null
  suspended_step_path_json: string | null
  suspend_payload_json: string | null
  final_result_json: string | null
  error: string | null
  staged_dir: string | null
  temp_root: string | null
  vault_draft_commit_id: string | null
  vault_draft_branch: string | null
  context_snapshot_json: string | null
  created_at: string
  updated_at: string
}

function parseJsonOrUndefined<T>(raw: string | null): T | undefined {
  if (raw === null || raw === '') return undefined
  return JSON.parse(raw) as T
}

function serializeJsonOrNull(value: unknown): string | null {
  if (value === undefined) return null
  return JSON.stringify(value)
}

function rowToRecord(row: StudioRunRow): StudioPersistedRunRecord {
  const strata = parseJsonOrUndefined<readonly (readonly string[])[]>(row.strata_json)
  const suspendedStepPath = parseJsonOrUndefined<readonly string[]>(row.suspended_step_path_json)
  const suspendPayload = parseJsonOrUndefined<unknown>(row.suspend_payload_json)
  const finalResult = parseJsonOrUndefined<unknown>(row.final_result_json)
  const contextSnapshot = parseJsonOrUndefined<Record<string, unknown>>(row.context_snapshot_json)

  return {
    runId: row.run_id,
    runKind: row.run_kind as StudioPersistedRunKind,
    status: row.status as StudioPersistedRunRecord['status'],
    workspace: row.workspace,
    ...(row.target_id !== null ? { targetId: row.target_id } : {}),
    ...(row.blueprint_id !== null ? { blueprintId: row.blueprint_id } : {}),
    ...(row.stage_id !== null ? { stageId: row.stage_id } : {}),
    workflowId: row.workflow_id,
    ...(strata !== undefined ? { strata } : {}),
    ...(suspendedStepPath !== undefined ? { suspendedStepPath } : {}),
    ...(suspendPayload !== undefined ? { suspendPayload } : {}),
    ...(finalResult !== undefined ? { finalResult } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.staged_dir !== null ? { stagedDir: row.staged_dir } : {}),
    ...(row.temp_root !== null ? { tempRoot: row.temp_root } : {}),
    ...(row.vault_draft_commit_id !== null
      ? { vaultDraftCommitId: row.vault_draft_commit_id }
      : {}),
    ...(row.vault_draft_branch !== null ? { vaultDraftBranch: row.vault_draft_branch } : {}),
    ...(contextSnapshot !== undefined ? { contextSnapshot } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function createStudioStorage(
  options: CreateStudioStorageOptions = {},
): StudioStorageBackend {
  const rawPath = options.storagePath?.trim()
  const isMemory = !rawPath || rawPath === ':memory:'

  if (isMemory) {
    const mastraStore = new InMemoryStore()
    const runs = new Map<string, StudioPersistedRunRecord>()
    let initialized = false

    return {
      storagePath: ':memory:',
      isPersistent: false,
      mastraStore,
      async init() {
        if (initialized) return
        await mastraStore.init()
        initialized = true
      },
      async upsertRun(record) {
        if (!initialized) await this.init()
        runs.set(record.runId, JSON.parse(JSON.stringify(record)) as StudioPersistedRunRecord)
      },
      async getRun(runId) {
        if (!initialized) await this.init()
        const found = runs.get(runId)
        return found ? (JSON.parse(JSON.stringify(found)) as StudioPersistedRunRecord) : null
      },
      async listRuns(filter) {
        if (!initialized) await this.init()
        return [...runs.values()]
          .filter((r) => (!filter?.runKind || r.runKind === filter.runKind))
          .filter((r) => (!filter?.status || r.status === filter.status))
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
          .map((r) => JSON.parse(JSON.stringify(r)) as StudioPersistedRunRecord)
      },
      async deleteRun(runId) {
        if (!initialized) await this.init()
        runs.delete(runId)
      },
      async close() {
        runs.clear()
        await mastraStore.close()
      },
    }
  }

  const absPath = resolve(rawPath)
  const companionDbPath = `${absPath}.studio.db`
  mkdirSync(dirname(absPath), { recursive: true })

  const mastraStore = new LibSQLStore({
    id: options.id ?? 'spec-ops-studio',
    url: `file:${absPath}`,
  })

  let db: DatabaseSync | null = null
  let initPromise: Promise<void> | null = null
  let closed = false

  const openCompanionDb = (): DatabaseSync => {
    if (closed) {
      throw new Error(`StudioStorageBackend (${absPath}) is already closed.`)
    }
    if (db) return db
    const opened = new DatabaseSync(companionDbPath)
    opened.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS studio_runs (
        run_id TEXT PRIMARY KEY,
        run_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        workspace TEXT NOT NULL,
        target_id TEXT,
        blueprint_id TEXT,
        stage_id TEXT,
        workflow_id TEXT NOT NULL,
        strata_json TEXT,
        suspended_step_path_json TEXT,
        suspend_payload_json TEXT,
        final_result_json TEXT,
        error TEXT,
        staged_dir TEXT,
        temp_root TEXT,
        vault_draft_commit_id TEXT,
        vault_draft_branch TEXT,
        context_snapshot_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_studio_runs_kind_status ON studio_runs(run_kind, status);
      CREATE INDEX IF NOT EXISTS idx_studio_runs_created_at ON studio_runs(created_at DESC);
    `)
    db = opened
    return opened
  }

  const ensureInit = async (): Promise<DatabaseSync> => {
    if (closed) {
      throw new Error(`StudioStorageBackend (${absPath}) is already closed.`)
    }
    if (!initPromise) {
      initPromise = (async () => {
        try {
          await mastraStore.init()
          if (closed) return
          openCompanionDb()
        } catch (err) {
          initPromise = null
          throw err
        }
      })()
    }
    await initPromise
    if (closed) {
      throw new Error(`StudioStorageBackend (${absPath}) is already closed.`)
    }
    return openCompanionDb()
  }

  return {
    storagePath: absPath,
    isPersistent: true,
    mastraStore,
    async init() {
      await ensureInit()
    },
    async upsertRun(record) {
      const conn = await ensureInit()
      const stmt = conn.prepare(`
        INSERT INTO studio_runs (
          run_id, run_kind, status, workspace, target_id, blueprint_id, stage_id,
          workflow_id, strata_json, suspended_step_path_json, suspend_payload_json,
          final_result_json, error, staged_dir, temp_root, vault_draft_commit_id,
          vault_draft_branch, context_snapshot_json, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?
        )
        ON CONFLICT(run_id) DO UPDATE SET
          run_kind = excluded.run_kind,
          status = excluded.status,
          workspace = excluded.workspace,
          target_id = excluded.target_id,
          blueprint_id = excluded.blueprint_id,
          stage_id = excluded.stage_id,
          workflow_id = excluded.workflow_id,
          strata_json = excluded.strata_json,
          suspended_step_path_json = excluded.suspended_step_path_json,
          suspend_payload_json = excluded.suspend_payload_json,
          final_result_json = excluded.final_result_json,
          error = excluded.error,
          staged_dir = excluded.staged_dir,
          temp_root = excluded.temp_root,
          vault_draft_commit_id = excluded.vault_draft_commit_id,
          vault_draft_branch = excluded.vault_draft_branch,
          context_snapshot_json = excluded.context_snapshot_json,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `)
      stmt.run(
        record.runId,
        record.runKind,
        record.status,
        record.workspace,
        record.targetId ?? null,
        record.blueprintId ?? null,
        record.stageId ?? null,
        record.workflowId,
        serializeJsonOrNull(record.strata),
        serializeJsonOrNull(record.suspendedStepPath),
        serializeJsonOrNull(record.suspendPayload),
        serializeJsonOrNull(record.finalResult),
        record.error ?? null,
        record.stagedDir ?? null,
        record.tempRoot ?? null,
        record.vaultDraftCommitId ?? null,
        record.vaultDraftBranch ?? null,
        serializeJsonOrNull(record.contextSnapshot),
        record.createdAt,
        record.updatedAt,
      )
    },
    async getRun(runId) {
      const conn = await ensureInit()
      const stmt = conn.prepare('SELECT * FROM studio_runs WHERE run_id = ?')
      const row = stmt.get(runId) as StudioRunRow | undefined
      return row ? rowToRecord(row) : null
    },
    async listRuns(filter) {
      const conn = await ensureInit()
      const clauses: string[] = []
      const params: string[] = []
      if (filter?.runKind) {
        clauses.push('run_kind = ?')
        params.push(filter.runKind)
      }
      if (filter?.status) {
        clauses.push('status = ?')
        params.push(filter.status)
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const stmt = conn.prepare(
        `SELECT * FROM studio_runs ${whereSql} ORDER BY created_at DESC`,
      )
      const rows = stmt.all(...params) as unknown as StudioRunRow[]
      return rows.map(rowToRecord)
    },
    async deleteRun(runId) {
      const conn = await ensureInit()
      const stmt = conn.prepare('DELETE FROM studio_runs WHERE run_id = ?')
      stmt.run(runId)
    },
    async close() {
      if (closed) return
      closed = true
      if (initPromise) {
        await initPromise.catch(() => {})
      }
      if (db) {
        db.close()
        db = null
      }
      await mastraStore.close()
    },
  }
}
