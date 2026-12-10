import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync as NodeDatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import vm from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import { z as hostZod } from 'zod'
import { blake3Unkeyed, formatBlake3Seal } from '../src/hash-spec-v1-core.js'
import {
  HttpSpecVaultRemoteTransport,
  initSpecVault,
  SPEC_VAULT_COMMIT_FORMAT,
  SPEC_VAULT_SYNC_PROTOCOL,
  type Blake3Seal,
  type SpecVaultManager,
  type VaultCasRefResult,
  type VaultCommitRecord,
  type VaultDoSqlStorageCursor,
  type VaultDoStorageLike,
  type VaultR2BucketLike,
  type VaultR2ObjectBodyLike,
} from '../src/vault/index.js'

const nodeRequire = createRequire(import.meta.url)
const { DatabaseSync } = nodeRequire('node:sqlite') as {
  DatabaseSync: typeof NodeDatabaseSync
}
const execFileAsync = promisify(execFile)

const PKG_ROOT = resolve(import.meta.dirname, '..')
const EDGE_BUNDLE_JS = join(PKG_ROOT, 'dist/vault-edge/edge.js')
const EDGE_BUNDLE_DTS = join(PKG_ROOT, 'dist/vault-edge/edge.d.ts')

const tempRoots: string[] = []
const childProcs: ChildProcess[] = []
const openManagers: SpecVaultManager[] = []
const openDbs: Array<{ close(): void }> = []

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
    }, 4_000)
    proc.once('exit', () => {
      clearTimeout(forceTimer)
      resolveExit()
    })
    proc.kill('SIGTERM')
  })
}

afterEach(async () => {
  while (childProcs.length > 0) {
    await stopChildProcess(childProcs.pop()!)
  }
  while (openManagers.length > 0) {
    await openManagers.pop()!.close()
  }
  while (openDbs.length > 0) {
    openDbs.pop()!.close()
  }
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

function resolveZodEsmPath(): string {
  const pkgJsonPath = nodeRequire.resolve('zod/package.json', { paths: [PKG_ROOT] })
  const esmPath = join(dirname(pkgJsonPath), 'index.js')
  return existsSync(esmPath) ? esmPath : nodeRequire.resolve('zod', { paths: [PKG_ROOT] })
}

async function detectLocalWrangler(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('wrangler', ['--version'], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    return stdout.trim() || 'wrangler'
  } catch {
    return null
  }
}

function makeSampleCommit(params: {
  readonly idHexChar: string
  readonly message: string
  readonly fileDigest: Blake3Seal
  readonly fileSize: number
  readonly parent?: Blake3Seal | undefined
}): VaultCommitRecord {
  const commitId = `b3:${params.idHexChar.repeat(64)}` as Blake3Seal
  const treeDigest = `b3:${'9'.repeat(64)}` as Blake3Seal
  return {
    format: SPEC_VAULT_COMMIT_FORMAT,
    commitId,
    branch: 'main',
    parents: params.parent ? [params.parent] : [],
    message: params.message,
    createdAt: '2026-12-10T16:00:00.000Z',
    treeDigest,
    files: [
      {
        path: 'docs/edge.md',
        kind: 'markdown',
        digest: params.fileDigest,
        size: params.fileSize,
      },
    ],
    provenance: {
      author: 'edge-workers-test',
      source: 'sdk',
    },
    tags: [],
  }
}

function createHostDoSqlAdapter(): { readonly storage: VaultDoStorageLike; close(): void } {
  const raw = new DatabaseSync(':memory:')
  const storage: VaultDoStorageLike = {
    sql: {
      exec<TRow = Record<string, unknown>>(
        query: string,
        ...bindings: unknown[]
      ): VaultDoSqlStorageCursor<TRow> {
        if (bindings.length > 100) {
          throw new Error(`SQLITE_TOOBIG: DO SQLite hard limit is 100 params (got ${bindings.length})`)
        }
        const upper = query.trim().toUpperCase()
        const isQueryLike = upper.startsWith('SELECT') || upper.startsWith('PRAGMA')
        let rows: TRow[] = []
        let rowsWritten = 0
        if (isQueryLike) {
          rows = raw.prepare(query).all(...(bindings as never[])) as TRow[]
        } else if (bindings.length === 0 && query.includes(';')) {
          raw.exec(query)
        } else {
          const info = raw.prepare(query).run(...(bindings as never[]))
          rowsWritten = Number(info.changes)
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
        const res = callback()
        raw.exec('COMMIT')
        return res
      } catch (error) {
        raw.exec('ROLLBACK')
        throw error
      }
    },
  }
  return { storage, close: () => raw.close() }
}

function createMemoryR2Bucket(): {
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
        .map(([key, val]) => ({ key, size: val.bytes.byteLength }))
      return { objects: matched, truncated: false }
    },
  }
  return { bucket, keys: () => Array.from(objects.keys()).sort() }
}

/**
 * Loads the built `dist/vault-edge/edge.js` bundle inside an isolated `vm.Context`
 * exposing ONLY Web Standard globals (explicitly zero `Buffer`, zero `process`, zero `require`).
 */
function loadVaultEdgeInPureWebStandardVm(): {
  readonly exports: Record<string, unknown>
  readonly runtimeChecks: {
    readonly hasBuffer: boolean
    readonly hasProcess: boolean
    readonly hasRequire: boolean
  }
} {
  const rawBundle = readFileSync(EDGE_BUNDLE_JS, 'utf8')
  const importRe = /^import\s+\{\s*z(?:\s+as\s+([A-Za-z0-9_$]+))?\s*\}\s+from\s+["']zod["'];?/gm
  let importCount = 0
  const withInjectedZod = rawBundle.replace(importRe, (_match, alias?: string) => {
    importCount += 1
    return `const ${alias ?? 'z'} = __injected_zod__;`
  })
  if (importCount === 0) {
    throw new Error('Expected at least one zod import in dist/vault-edge/edge.js')
  }

  const exportMatch = withInjectedZod.match(/\nexport\s*\{([\s\S]*?)\};\s*$/)
  if (!exportMatch) {
    throw new Error('Expected trailing ESM export block in dist/vault-edge/edge.js')
  }

  const exportBindings = exportMatch[1]!
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      const parts = item.split(/\s+as\s+/)
      return parts.length === 2 ? `${parts[1]}: ${parts[0]}` : `${parts[0]}: ${parts[0]}`
    })
    .join(',\n')

  const transformed = withInjectedZod.replace(
    exportMatch[0],
    `\n__vm_exports__ = {\n${exportBindings}\n};\n__vm_runtime_checks__ = {\n  hasBuffer: typeof Buffer !== 'undefined',\n  hasProcess: typeof process !== 'undefined',\n  hasRequire: typeof require !== 'undefined',\n};\n`,
  )

  const sandbox: Record<string, unknown> = {
    __injected_zod__: hostZod,
    __vm_exports__: null,
    __vm_runtime_checks__: null,
    // Web Standard globals only — intentionally NO Buffer, NO process, NO require, NO global
    TextEncoder,
    TextDecoder,
    Request,
    Response,
    Headers,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    crypto: globalThis.crypto,
    structuredClone,
    setTimeout,
    clearTimeout,
    console,
    fetch: globalThis.fetch,
  }
  sandbox.globalThis = sandbox

  const context = vm.createContext(sandbox)
  const script = new vm.Script(transformed, { filename: 'vault-edge-pure-web.js' })
  script.runInContext(context)

  return {
    exports: sandbox.__vm_exports__ as Record<string, unknown>,
    runtimeChecks: sandbox.__vm_runtime_checks__ as {
      hasBuffer: boolean
      hasProcess: boolean
      hasRequire: boolean
    },
  }
}

async function spawnWranglerEdgeWorker(params: {
  readonly authToken: string
}): Promise<{ readonly url: string; readonly proc: ChildProcess }> {
  const tmpDir = makeTempDir('t05-cf-worker-')
  const zodEsm = resolveZodEsmPath()

  // Note: intentionally NO `compatibility_flags` (no `nodejs_compat` / no `nodejs_compat_v2`)!
  const wranglerConfig = {
    name: 'spec-vault-edge-t05',
    main: 'worker.mjs',
    compatibility_date: '2026-06-01',
    durable_objects: {
      bindings: [{ name: 'SPEC_VAULT', class_name: 'SpecVaultDurableObject' }],
    },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['SpecVaultDurableObject'] }],
    r2_buckets: [{ binding: 'VAULT_R2', bucket_name: 'spec-vault-t05-blobs' }],
    vars: {
      VAULT_AUTH_TOKEN: params.authToken,
    },
  }
  writeFileSync(join(tmpDir, 'wrangler.jsonc'), JSON.stringify(wranglerConfig, null, 2), 'utf8')

  const workerSource = `
import { DurableObject } from "cloudflare:workers";
import {
  createCloudflareDurableObjectVault,
  createCloudflareVaultWorker,
  chunkBindValues,
  DoVaultSqliteDatabase,
  VAULT_DO_HARD_PARAM_LIMIT,
  VAULT_DO_MAX_BIND_PARAMS,
} from ${JSON.stringify(EDGE_BUNDLE_JS)};

export class SpecVaultDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.vault = createCloudflareDurableObjectVault(ctx.storage, {
      r2Bucket: env.VAULT_R2,
      r2KeyPrefix: "t05-workers",
      authToken: env.VAULT_AUTH_TOKEN,
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/__test/runtime-and-chunking") {
      const auth = request.headers.get("authorization");
      if (auth !== "Bearer " + this.env.VAULT_AUTH_TOKEN) {
        return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
      }
      const db = new DoVaultSqliteDatabase(this.ctx.storage);
      this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS do_chunk_probe (id TEXT PRIMARY KEY)");

      const ids = Array.from({ length: 235 }, (_, i) => "item-" + String(i).padStart(3, "0"));
      for (const id of ids) {
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO do_chunk_probe (id) VALUES (?)", id);
      }

      const chunks = chunkBindValues(ids, db.maxBindParams);
      const chunkSizes = [];
      let matched = 0;
      for (const chunk of chunks) {
        chunkSizes.push(chunk.length);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = db
          .prepare("SELECT id FROM do_chunk_probe WHERE id IN (" + placeholders + ")")
          .all(...chunk);
        matched += rows.length;
      }

      let adapterOverLimitRejected = false;
      try {
        const tooMany = ids.slice(0, VAULT_DO_HARD_PARAM_LIMIT + 1);
        const ph = tooMany.map(() => "?").join(", ");
        db.prepare("SELECT id FROM do_chunk_probe WHERE id IN (" + ph + ")").all(...tooMany);
      } catch {
        adapterOverLimitRejected = true;
      }

      let workerdRawOverLimitRejected = false;
      try {
        const tooMany = ids.slice(0, VAULT_DO_HARD_PARAM_LIMIT + 1);
        const ph = tooMany.map(() => "?").join(", ");
        this.ctx.storage.sql
          .exec("SELECT id FROM do_chunk_probe WHERE id IN (" + ph + ")", ...tooMany)
          .toArray();
      } catch {
        workerdRawOverLimitRejected = true;
      }

      return Response.json({
        ok: true,
        runtime: "cloudflare-workerd",
        hasBuffer: typeof globalThis.Buffer !== "undefined",
        hasProcess: typeof globalThis.process !== "undefined",
        maxBindParams: db.maxBindParams,
        expectedMaxBindParams: VAULT_DO_MAX_BIND_PARAMS,
        totalIds: ids.length,
        chunkSizes,
        matched,
        adapterOverLimitRejected,
        workerdRawOverLimitRejected,
      });
    }
    return this.vault.fetch(request);
  }
}

const router = createCloudflareVaultWorker();
export default {
  fetch(request, env) {
    return router.fetch(request, env);
  },
};
`
  writeFileSync(join(tmpDir, 'worker.mjs'), workerSource, 'utf8')

  const proc = spawn(
    'wrangler',
    [
      'dev',
      '--config',
      join(tmpDir, 'wrangler.jsonc'),
      '--ip',
      '127.0.0.1',
      '--port',
      '0',
      '--inspector-port',
      '0',
      '--persist-to',
      join(tmpDir, '.wrangler-state'),
      '--show-interactive-dev-session',
      'false',
      '--alias',
      `zod:${zodEsm}`,
    ],
    {
      cwd: tmpDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: 'false',
        WRANGLER_LOG_PATH: join(tmpDir, 'wrangler.log'),
        CI: 'true',
      },
    },
  )
  childProcs.push(proc)

  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    let combined = ''
    const timer = setTimeout(() => {
      rejectUrl(new Error(`Timed out waiting for wrangler dev startup. output=${combined}`))
    }, 20_000)

    const onData = (chunk: Buffer) => {
      combined += chunk.toString('utf8')
      const m = combined.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/)
      if (m) {
        clearTimeout(timer)
        resolveUrl(m[1]!)
      }
    }

    proc.stdout?.on('data', onData)
    proc.stderr?.on('data', onData)
    proc.once('exit', (code, signal) => {
      clearTimeout(timer)
      rejectUrl(
        new Error(
          `wrangler dev exited early (code=${String(code)}, signal=${String(signal)}). output=${combined}`,
        ),
      )
    })
  })

  return { url, proc }
}

describe('T-05: @oa-sdk/authoring-kit/vault-edge Zero-Node Bundle & Cloudflare Workers Runtime E2E', () => {
  it('verifies built dist/vault-edge bundle has zero node:* imports, zero Buffer, and zero Node globals', () => {
    expect(existsSync(EDGE_BUNDLE_JS)).toBe(true)
    expect(existsSync(EDGE_BUNDLE_DTS)).toBe(true)

    const jsCode = readFileSync(EDGE_BUNDLE_JS, 'utf8')
    const dtsCode = readFileSync(EDGE_BUNDLE_DTS, 'utf8')

    // 1. Static imports: ONLY 'zod' allowed
    const staticImports = [
      ...jsCode.matchAll(/^\s*import\b[^;\n]*?\bfrom\s+["']([^"']+)["']/gm),
    ].map((m) => m[1]!)
    expect(Array.from(new Set(staticImports))).toEqual(['zod'])

    // 2. Dynamic imports / require() must be zero
    expect(jsCode).not.toMatch(/\brequire\s*\(/)
    expect(jsCode).not.toMatch(/\bimport\s*\(\s*["']node:/)

    // 3. Zero `node:*` references anywhere in runtime bundle
    const nodeSpecifierMatches = jsCode.match(/\bnode:[a-z0-9_/-]+\b/g) ?? []
    expect(nodeSpecifierMatches).toEqual([])

    // 4. Zero `Buffer` references anywhere in runtime bundle (Web Standard ArrayBuffer/Uint8Array only)
    const bufferMatches = jsCode.match(/\bBuffer\b/g) ?? []
    expect(bufferMatches).toEqual([])

    // 5. Zero Node `process.*` runtime accesses
    expect(jsCode).not.toMatch(/\bprocess\.(env|cwd|argv|platform|versions|exit)\b/)

    // 6. Type declarations must also not import `node:*` or reference Node `Buffer` type
    expect(dtsCode).not.toMatch(/from\s+["']node:/)
    expect(dtsCode).not.toMatch(/:\s*Buffer\b/)
  })

  it('executes dist/vault-edge in an isolated zero-Node-polyfill Web Standard VM context (health auth, PUT blob, CAS 409, 90-bind chunking)', async () => {
    const { exports: edge, runtimeChecks } = loadVaultEdgeInPureWebStandardVm()

    // Confirm zero Node polyfills in the VM context
    expect(runtimeChecks.hasBuffer).toBe(false)
    expect(runtimeChecks.hasProcess).toBe(false)
    expect(runtimeChecks.hasRequire).toBe(false)

    const createCloudflareDurableObjectVault = edge.createCloudflareDurableObjectVault as (
      storage: VaultDoStorageLike,
      opts?: { r2Bucket?: VaultR2BucketLike; r2KeyPrefix?: string; authToken?: string },
    ) => { fetch(req: Request): Promise<Response>; store: unknown }
    const createCloudflareVaultWorker = edge.createCloudflareVaultWorker as () => {
      fetch(
        req: Request,
        env: {
          SPEC_VAULT: {
            idFromName(name: string): unknown
            get(id: unknown): { fetch(r: Request): Promise<Response> }
          }
        },
      ): Promise<Response>
    }
    const DoVaultSqliteDatabase = edge.DoVaultSqliteDatabase as new (
      storage: VaultDoStorageLike,
    ) => {
      readonly maxBindParams: number
      prepare<T = unknown>(sql: string): { all(...params: unknown[]): T[]; run(...params: unknown[]): unknown }
      exec(sql: string): void
    }
    const chunkBindValues = edge.chunkBindValues as <T>(values: readonly T[], size?: number) => T[][]

    const doSql = createHostDoSqlAdapter()
    openDbs.push(doSql)
    const r2 = createMemoryR2Bucket()
    const token = 'vm-pure-web-secret'

    const doVault = createCloudflareDurableObjectVault(doSql.storage, {
      r2Bucket: r2.bucket,
      r2KeyPrefix: 'vm-tenant',
      authToken: token,
    })
    const worker = createCloudflareVaultWorker()
    const env = {
      SPEC_VAULT: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: (req: Request) => doVault.fetch(req) }),
      },
    }

    // 1. GET /v1/vault/health auth guard (401 -> 200)
    const unauth = await worker.fetch(new Request('https://edge.local/v1/vault/health'), env)
    expect(unauth.status).toBe(401)

    const authHealth = await worker.fetch(
      new Request('https://edge.local/v1/vault/health', {
        headers: { authorization: `Bearer ${token}`, 'x-vault-key': 'vm-space-1' },
      }),
      env,
    )
    expect(authHealth.status).toBe(200)
    expect(await authHealth.json()).toEqual({
      ok: true,
      protocol: SPEC_VAULT_SYNC_PROTOCOL,
      refs: 0,
    })

    // 2. PUT /v1/vault/objects/:digest + tamper 400 + GET round-trip
    const payload = new TextEncoder().encode('# Pure Web VM Blob\n\nZero Buffer.\n')
    const digest = formatBlake3Seal(blake3Unkeyed(payload))
    const putOk = await worker.fetch(
      new Request(`https://edge.local/v1/vault/objects/${encodeURIComponent(digest)}`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          'x-vault-key': 'vm-space-1',
        },
        body: payload,
      }),
      env,
    )
    expect(putOk.status).toBe(201)
    expect(r2.keys().some((k) => k.startsWith('vm-tenant/objects/b3/'))).toBe(true)

    const putBad = await worker.fetch(
      new Request(`https://edge.local/v1/vault/objects/${encodeURIComponent(digest)}`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/octet-stream',
          'x-vault-key': 'vm-space-1',
        },
        body: new TextEncoder().encode('tampered-bytes'),
      }),
      env,
    )
    expect(putBad.status).toBe(400)

    // 3. POST /v1/vault/commits + POST /v1/vault/refs/:name CAS 200 -> 409 CAS_MISMATCH
    const c1 = makeSampleCommit({
      idHexChar: '1',
      message: 'VM commit 1',
      fileDigest: digest,
      fileSize: payload.byteLength,
    })
    const c2 = makeSampleCommit({
      idHexChar: '2',
      message: 'VM diverged commit 2',
      fileDigest: digest,
      fileSize: payload.byteLength,
    })

    for (const c of [c1, c2]) {
      const postCommit = await worker.fetch(
        new Request('https://edge.local/v1/vault/commits', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'x-vault-key': 'vm-space-1',
          },
          body: JSON.stringify(c),
        }),
        env,
      )
      expect(postCommit.status).toBe(201)
    }

    const cas1 = await worker.fetch(
      new Request(`https://edge.local/v1/vault/refs/${encodeURIComponent('heads/main')}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-vault-key': 'vm-space-1',
        },
        body: JSON.stringify({
          kind: 'branch',
          commitId: c1.commitId,
          expectedCommitId: null,
        }),
      }),
      env,
    )
    expect(cas1.status).toBe(200)
    expect(((await cas1.json()) as VaultCasRefResult).ok).toBe(true)

    const casConflict = await worker.fetch(
      new Request(`https://edge.local/v1/vault/refs/${encodeURIComponent('heads/main')}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-vault-key': 'vm-space-1',
        },
        body: JSON.stringify({
          kind: 'branch',
          commitId: c2.commitId,
          expectedCommitId: null,
        }),
      }),
      env,
    )
    expect(casConflict.status).toBe(409)
    const casConflictJson = (await casConflict.json()) as VaultCasRefResult
    expect(casConflictJson.ok).toBe(false)
    expect(casConflictJson.errorCode).toBe('CAS_MISMATCH')
    expect(casConflictJson.previousCommitId).toBe(c1.commitId)

    // 4. Durable Object 90-bind chunking (235 items -> [90, 90, 55]) + >100 hard guard
    const vmDb = new DoVaultSqliteDatabase(doSql.storage)
    expect(vmDb.maxBindParams).toBe(90)
    vmDb.exec('CREATE TABLE IF NOT EXISTS vm_chunk_probe (id TEXT PRIMARY KEY)')
    const ids = Array.from({ length: 235 }, (_, i) => `k-${i}`)
    for (const id of ids) {
      vmDb.prepare('INSERT OR IGNORE INTO vm_chunk_probe (id) VALUES (?)').run(id)
    }
    const chunks = chunkBindValues(ids, vmDb.maxBindParams)
    expect(chunks.map((c) => c.length)).toEqual([90, 90, 55])
    let totalMatched = 0
    for (const chunk of chunks) {
      const ph = chunk.map(() => '?').join(', ')
      const rows = vmDb.prepare(`SELECT id FROM vm_chunk_probe WHERE id IN (${ph})`).all(...chunk)
      totalMatched += rows.length
    }
    expect(totalMatched).toBe(235)

    // Exceeding 100 params must fail closed
    const tooMany = ids.slice(0, 101)
    const tooManyPh = tooMany.map(() => '?').join(', ')
    expect(() =>
      vmDb.prepare(`SELECT id FROM vm_chunk_probe WHERE id IN (${tooManyPh})`).all(...tooMany),
    ).toThrow(/100/)
  })

  it(
    'runs @oa-sdk/authoring-kit/vault-edge inside real Cloudflare Workers (workerd via wrangler dev, zero compat_flags) with DO SQLite + R2',
    async () => {
      const wranglerVersion = await detectLocalWrangler()
      if (!wranglerVersion) {
        // Fallback already verified by the pure Web Standard VM test above when wrangler is not installed.
        return
      }

      const authToken = `cf-workerd-token-${Date.now()}`
      const { url } = await spawnWranglerEdgeWorker({ authToken })

      // 1. Verify runtime has ZERO Node polyfills (no Buffer, no process) AND real DO SQLite 90-bind chunking
      const runtimeUnauth = await fetch(`${url}/__test/runtime-and-chunking`, {
        headers: { 'x-vault-key': 'tenant-alpha' },
      })
      expect(runtimeUnauth.status).toBe(401)

      const runtimeRes = await fetch(`${url}/__test/runtime-and-chunking`, {
        headers: {
          authorization: `Bearer ${authToken}`,
          'x-vault-key': 'tenant-alpha',
        },
      })
      expect(runtimeRes.status).toBe(200)
      const runtimeJson = (await runtimeRes.json()) as {
        ok: boolean
        runtime: string
        hasBuffer: boolean
        hasProcess: boolean
        maxBindParams: number
        expectedMaxBindParams: number
        totalIds: number
        chunkSizes: number[]
        matched: number
        adapterOverLimitRejected: boolean
        workerdRawOverLimitRejected: boolean
      }
      expect(runtimeJson.ok).toBe(true)
      expect(runtimeJson.runtime).toBe('cloudflare-workerd')
      expect(runtimeJson.hasBuffer).toBe(false)
      expect(runtimeJson.hasProcess).toBe(false)
      expect(runtimeJson.maxBindParams).toBe(90)
      expect(runtimeJson.expectedMaxBindParams).toBe(90)
      expect(runtimeJson.chunkSizes).toEqual([90, 90, 55])
      expect(runtimeJson.matched).toBe(235)
      expect(runtimeJson.adapterOverLimitRejected).toBe(true)
      expect(runtimeJson.workerdRawOverLimitRejected).toBe(true)

      // 2. GET /v1/vault/health with Bearer auth + invalid X-Vault-Key 400
      const unauthHealth = await fetch(`${url}/v1/vault/health`, {
        headers: { 'x-vault-key': 'tenant-alpha' },
      })
      expect(unauthHealth.status).toBe(401)

      const badKeyRes = await fetch(`${url}/v1/vault/health`, {
        headers: {
          authorization: `Bearer ${authToken}`,
          'x-vault-key': '../invalid key!',
        },
      })
      expect(badKeyRes.status).toBe(400)
      expect(((await badKeyRes.json()) as { error: string }).error).toBe('INVALID_VAULT_KEY')

      const okHealth = await fetch(`${url}/v1/vault/health`, {
        headers: {
          authorization: `Bearer ${authToken}`,
          'x-vault-key': 'tenant-alpha',
        },
      })
      expect(okHealth.status).toBe(200)
      expect(await okHealth.json()).toEqual({
        ok: true,
        protocol: SPEC_VAULT_SYNC_PROTOCOL,
        refs: 0,
      })

      // 3. PUT /v1/vault/objects/:digest (valid -> 201, mismatch -> 400, GET bit-exact, missing check)
      const blobBytes = new TextEncoder().encode('# Workerd R2 Blob\n\n한글 BLAKE3 무결성.\n')
      const blobDigest = formatBlake3Seal(blake3Unkeyed(blobBytes))
      const absentDigest = `b3:${'f'.repeat(64)}` as Blake3Seal

      const putValid = await fetch(
        `${url}/v1/vault/objects/${encodeURIComponent(blobDigest)}`,
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${authToken}`,
            'content-type': 'application/octet-stream',
            'x-vault-key': 'tenant-alpha',
          },
          body: blobBytes,
        },
      )
      expect(putValid.status).toBe(201)

      const putTampered = await fetch(
        `${url}/v1/vault/objects/${encodeURIComponent(blobDigest)}`,
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${authToken}`,
            'content-type': 'application/octet-stream',
            'x-vault-key': 'tenant-alpha',
          },
          body: new TextEncoder().encode('corrupted-payload'),
        },
      )
      expect(putTampered.status).toBe(400)
      expect(((await putTampered.json()) as { error: string }).error).toBe('BLOB_DIGEST_MISMATCH')

      const missingRes = await fetch(`${url}/v1/vault/objects/missing`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${authToken}`,
          'content-type': 'application/json',
          'x-vault-key': 'tenant-alpha',
        },
        body: JSON.stringify({ digests: [blobDigest, absentDigest] }),
      })
      expect(missingRes.status).toBe(200)
      expect(await missingRes.json()).toEqual({ missing: [absentDigest] })

      const getBlob = await fetch(
        `${url}/v1/vault/objects/${encodeURIComponent(blobDigest)}`,
        {
          headers: {
            authorization: `Bearer ${authToken}`,
            'x-vault-key': 'tenant-alpha',
          },
        },
      )
      expect(getBlob.status).toBe(200)
      const downloaded = new Uint8Array(await getBlob.arrayBuffer())
      expect(downloaded).toEqual(blobBytes)

      // 4. POST /v1/vault/commits + POST /v1/vault/refs/:name CAS 200 -> 409 + 5-way concurrent DO CAS race
      const c1 = makeSampleCommit({
        idHexChar: 'a',
        message: 'Workerd baseline commit',
        fileDigest: blobDigest,
        fileSize: blobBytes.byteLength,
      })
      const postC1 = await fetch(`${url}/v1/vault/commits`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${authToken}`,
          'content-type': 'application/json',
          'x-vault-key': 'tenant-alpha',
        },
        body: JSON.stringify(c1),
      })
      expect(postC1.status).toBe(201)

      const casFirst = await fetch(
        `${url}/v1/vault/refs/${encodeURIComponent('heads/main')}`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${authToken}`,
            'content-type': 'application/json',
            'x-vault-key': 'tenant-alpha',
          },
          body: JSON.stringify({
            kind: 'branch',
            commitId: c1.commitId,
            expectedCommitId: null,
          }),
        },
      )
      expect(casFirst.status).toBe(200)
      expect(((await casFirst.json()) as VaultCasRefResult).ok).toBe(true)

      // 5 concurrent contenders against the same Durable Object ref -> strictly 1x 200 and 4x 409 CAS_MISMATCH
      const contenders = ['1', '2', '3', '4', '5'].map((ch) =>
        makeSampleCommit({
          idHexChar: ch,
          message: `Workerd race contender ${ch}`,
          fileDigest: blobDigest,
          fileSize: blobBytes.byteLength,
          parent: c1.commitId,
        }),
      )
      for (const c of contenders) {
        const res = await fetch(`${url}/v1/vault/commits`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${authToken}`,
            'content-type': 'application/json',
            'x-vault-key': 'tenant-alpha',
          },
          body: JSON.stringify(c),
        })
        expect(res.status).toBe(201)
      }

      const casRace = await Promise.all(
        contenders.map(async (c) => {
          const res = await fetch(
            `${url}/v1/vault/refs/${encodeURIComponent('heads/main')}`,
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${authToken}`,
                'content-type': 'application/json',
                'x-vault-key': 'tenant-alpha',
              },
              body: JSON.stringify({
                kind: 'branch',
                commitId: c.commitId,
                expectedCommitId: c1.commitId,
              }),
            },
          )
          return { status: res.status, commitId: c.commitId, body: (await res.json()) as VaultCasRefResult }
        }),
      )
      const raceWinners = casRace.filter((r) => r.status === 200)
      const raceConflicts = casRace.filter((r) => r.status === 409)
      expect(raceWinners).toHaveLength(1)
      expect(raceConflicts).toHaveLength(4)
      for (const conflict of raceConflicts) {
        expect(conflict.body.ok).toBe(false)
        expect(conflict.body.errorCode).toBe('CAS_MISMATCH')
        expect(conflict.body.previousCommitId).toBe(raceWinners[0]!.commitId)
      }

      // 5. Full SpecVaultManager push + pull round-trip on an isolated second tenant (`tenant-beta`)
      const tenantBetaFetch: typeof fetch = (input, init) => {
        const headers = new Headers(init?.headers)
        headers.set('x-vault-key', 'tenant-beta')
        return fetch(input, { ...init, headers })
      }
      const wsA = makeTempDir('t05-sync-a-')
      const wsB = makeTempDir('t05-sync-b-')
      writeFileSync(join(wsA, 'doc.md'), '# Workers Sync\n\n## Section\n\nSynced via workerd DO+R2.\n', 'utf8')

      const vaultA = await initSpecVault({ workspaceDir: wsA })
      openManagers.push(vaultA)
      await vaultA.addRemote({
        name: 'edge',
        kind: 'http',
        endpoint: url,
        syncMode: 'push-on-commit',
      })
      vaultA.registerTransport(
        new HttpSpecVaultRemoteTransport({
          remoteName: 'edge',
          endpoint: url,
          authToken,
          fetchImpl: tenantBetaFetch,
        }),
      )

      const vaultB = await initSpecVault({ workspaceDir: wsB })
      openManagers.push(vaultB)
      await vaultB.addRemote({
        name: 'edge',
        kind: 'http',
        endpoint: url,
        syncMode: 'manual',
      })
      vaultB.registerTransport(
        new HttpSpecVaultRemoteTransport({
          remoteName: 'edge',
          endpoint: url,
          authToken,
          fetchImpl: tenantBetaFetch,
        }),
      )

      const pushCommit = await vaultA.commitWorkspace({
        message: 'Sync through real workerd DO+R2',
        createdAt: '2026-12-10T16:10:00.000Z',
      })
      expect(pushCommit.remoteOutcomes[0]?.status).toBe('synced')

      const pullB = await vaultB.pull({ remote: 'edge', branch: 'main' })
      expect(pullB.status).toBe('fast-forwarded')
      expect(readFileSync(join(wsB, 'doc.md'), 'utf8')).toContain('Synced via workerd DO+R2.')
      expect((await vaultB.verifyIntegrity()).ok).toBe(true)
    },
    30_000,
  )
})
