import { z } from 'zod'
import {
  type Blake3Seal,
  SPEC_VAULT_SYNC_PROTOCOL,
  type SpecVaultRemoteTransport,
  type SpecVaultStore,
  type VaultCasRefResult,
  type VaultCommitRecord,
  VaultCommitRecordZodSchema,
  type VaultRefKind,
  VaultRefKindZodSchema,
  type VaultRefRecord,
  VaultRefRecordZodSchema,
  type VaultRemoteKind,
} from './types.js'

const B3_SEAL_RE = /^b3:[0-9a-f]{64}$/
const Blake3SealZodSchema = z.string().regex(B3_SEAL_RE)

const VaultHealthResponseZodSchema = z.object({
  ok: z.boolean(),
  protocol: z.string(),
  refs: z.number(),
})

const VaultRefsListResponseZodSchema = z.object({
  refs: z.array(VaultRefRecordZodSchema),
})

const VaultMissingBlobsResponseZodSchema = z.object({
  missing: z.array(Blake3SealZodSchema),
})

const VaultAncestorsResponseZodSchema = z.object({
  ancestors: z.array(Blake3SealZodSchema),
})

const VaultCasRefResultZodSchema = z.object({
  ok: z.boolean(),
  name: z.string().min(1),
  kind: VaultRefKindZodSchema,
  previousCommitId: Blake3SealZodSchema.nullable(),
  commitId: Blake3SealZodSchema,
  errorCode: z.literal('CAS_MISMATCH').optional(),
})

const VaultRefUpdateBodyZodSchema = z.object({
  kind: z.unknown().optional(),
  commitId: z.unknown().optional(),
  expectedCommitId: z.unknown().optional(),
})

const VaultMissingBlobsBodyZodSchema = z.object({
  digests: z.unknown().optional(),
})

export class VaultRemoteUnavailableError extends Error {
  readonly code = 'VAULT_REMOTE_UNAVAILABLE'
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'VaultRemoteUnavailableError'
  }
}

export class VaultRemoteConflictError extends Error {
  readonly code = 'CONFLICT_DIVERGED_REF'
  readonly refName: string
  readonly expectedCommitId: Blake3Seal | null
  readonly actualCommitId: Blake3Seal | null
  constructor(params: {
    readonly refName: string
    readonly expectedCommitId: Blake3Seal | null
    readonly actualCommitId: Blake3Seal | null
  }) {
    super(
      `CAS conflict on ref '${params.refName}': expected ${params.expectedCommitId ?? '<none>'}, remote at ${params.actualCommitId ?? '<none>'}`,
    )
    this.name = 'VaultRemoteConflictError'
    this.refName = params.refName
    this.expectedCommitId = params.expectedCommitId
    this.actualCommitId = params.actualCommitId
  }
}

/**
 * In-process or local-directory `SpecVaultRemoteTransport` backed directly by a `SpecVaultStore`.
 */
export class DirectSpecVaultRemoteTransport implements SpecVaultRemoteTransport {
  readonly remoteName: string
  readonly kind: VaultRemoteKind
  readonly endpoint: string
  private readonly store: SpecVaultStore

  constructor(params: {
    readonly remoteName: string
    readonly endpoint: string
    readonly store: SpecVaultStore
    readonly kind?: VaultRemoteKind | undefined
  }) {
    this.remoteName = params.remoteName
    this.endpoint = params.endpoint
    this.store = params.store
    this.kind = params.kind ?? 'local-dir'
  }

  async health(): Promise<{
    readonly ok: boolean
    readonly protocol: string
    readonly refs: number
  }> {
    const refs = await this.store.listRefs()
    return {
      ok: true,
      protocol: SPEC_VAULT_SYNC_PROTOCOL,
      refs: refs.length,
    }
  }

  async listRefs(): Promise<readonly VaultRefRecord[]> {
    return this.store.listRefs()
  }

  async getRef(name: string): Promise<VaultRefRecord | null> {
    return this.store.getRef(name)
  }

  async findMissingBlobs(digests: readonly Blake3Seal[]): Promise<readonly Blake3Seal[]> {
    const missing: Blake3Seal[] = []
    for (const digest of digests) {
      if (!(await this.store.hasBlob(digest))) {
        missing.push(digest)
      }
    }
    return missing
  }

  async putBlob(digest: Blake3Seal, bytes: Uint8Array): Promise<void> {
    await this.store.putBlob(bytes, digest)
  }

  async getBlob(digest: Blake3Seal): Promise<Uint8Array | null> {
    return this.store.getBlob(digest)
  }

  async putCommit(commit: VaultCommitRecord): Promise<void> {
    await this.store.putCommit(commit)
  }

  async getCommit(commitId: Blake3Seal): Promise<VaultCommitRecord | null> {
    return this.store.getCommit(commitId)
  }

  async getAncestors(commitId: Blake3Seal): Promise<readonly Blake3Seal[]> {
    return this.store.getAncestors(commitId)
  }

  async updateRefCas(input: {
    readonly name: string
    readonly kind: VaultRefKind
    readonly commitId: Blake3Seal
    readonly expectedCommitId: Blake3Seal | null
  }): Promise<VaultCasRefResult> {
    return this.store.updateRefCas(input)
  }
}

export interface HttpSpecVaultRemoteOptions {
  readonly remoteName: string
  readonly endpoint: string
  readonly authToken?: string | undefined
  readonly timeoutMs?: number | undefined
  readonly fetchImpl?: typeof fetch | undefined
}

/**
 * Standard Fetch (`spec-vault-sync/v1`) remote client transport compatible with
 * Node HTTP servers, Cloudflare Workers + D1/R2 handlers, and Hono routes.
 */
export class HttpSpecVaultRemoteTransport implements SpecVaultRemoteTransport {
  readonly remoteName: string
  readonly kind: VaultRemoteKind = 'http'
  readonly endpoint: string
  private readonly authToken?: string | undefined
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(options: HttpSpecVaultRemoteOptions) {
    this.remoteName = options.remoteName
    this.endpoint = options.endpoint.replace(/\/+$/, '')
    this.authToken = options.authToken
    this.timeoutMs = options.timeoutMs ?? 15_000
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private async request(
    subpath: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers)
    if (this.authToken) {
      headers.set('authorization', `Bearer ${this.authToken}`)
    }
    headers.set('x-spec-vault-protocol', SPEC_VAULT_SYNC_PROTOCOL)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchImpl(`${this.endpoint}${subpath}`, {
        ...init,
        headers,
        signal: controller.signal,
      })
      return response
    } catch (error) {
      throw new VaultRemoteUnavailableError(
        `Remote vault '${this.remoteName}' (${this.endpoint}) is unreachable: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    } finally {
      clearTimeout(timer)
    }
  }

  async health(): Promise<{
    readonly ok: boolean
    readonly protocol: string
    readonly refs: number
  }> {
    const res = await this.request('/v1/vault/health')
    if (!res.ok) {
      throw new VaultRemoteUnavailableError(
        `Remote vault health returned HTTP ${res.status}`,
      )
    }
    const text = await res.text()
    return VaultHealthResponseZodSchema.parse(JSON.parse(text))
  }

  async listRefs(): Promise<readonly VaultRefRecord[]> {
    const res = await this.request('/v1/vault/refs')
    if (!res.ok) {
      throw new Error(`Failed to list remote refs: HTTP ${res.status}`)
    }
    const text = await res.text()
    const body = VaultRefsListResponseZodSchema.parse(JSON.parse(text))
    return body.refs as VaultRefRecord[]
  }

  async getRef(name: string): Promise<VaultRefRecord | null> {
    const res = await this.request(`/v1/vault/refs/${encodeURIComponent(name)}`)
    if (res.status === 404) return null
    if (!res.ok) {
      throw new Error(`Failed to get remote ref '${name}': HTTP ${res.status}`)
    }
    const text = await res.text()
    return VaultRefRecordZodSchema.parse(JSON.parse(text)) as VaultRefRecord
  }

  async findMissingBlobs(digests: readonly Blake3Seal[]): Promise<readonly Blake3Seal[]> {
    if (digests.length === 0) return []
    const res = await this.request('/v1/vault/objects/missing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ digests }),
    })
    if (!res.ok) {
      throw new Error(`Failed to negotiate missing blobs: HTTP ${res.status}`)
    }
    const text = await res.text()
    const body = VaultMissingBlobsResponseZodSchema.parse(JSON.parse(text))
    return body.missing as Blake3Seal[]
  }

  async putBlob(digest: Blake3Seal, bytes: Uint8Array): Promise<void> {
    const bodyBytes = new Uint8Array(bytes.byteLength)
    bodyBytes.set(bytes)
    const res = await this.request(`/v1/vault/objects/${encodeURIComponent(digest)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: bodyBytes.buffer,
    })
    if (!res.ok) {
      const msg = await res.text()
      throw new Error(`Failed to upload blob '${digest}': HTTP ${res.status} ${msg}`)
    }
  }

  async getBlob(digest: Blake3Seal): Promise<Uint8Array | null> {
    const res = await this.request(`/v1/vault/objects/${encodeURIComponent(digest)}`)
    if (res.status === 404) return null
    if (!res.ok) {
      throw new Error(`Failed to fetch blob '${digest}': HTTP ${res.status}`)
    }
    const buf = await res.arrayBuffer()
    return new Uint8Array(buf)
  }

  async putCommit(commit: VaultCommitRecord): Promise<void> {
    const res = await this.request('/v1/vault/commits', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(commit),
    })
    if (!res.ok) {
      const msg = await res.text()
      throw new Error(`Failed to push commit '${commit.commitId}': HTTP ${res.status} ${msg}`)
    }
  }

  async getCommit(commitId: Blake3Seal): Promise<VaultCommitRecord | null> {
    const res = await this.request(`/v1/vault/commits/${encodeURIComponent(commitId)}`)
    if (res.status === 404) return null
    if (!res.ok) {
      throw new Error(`Failed to fetch commit '${commitId}': HTTP ${res.status}`)
    }
    const text = await res.text()
    return VaultCommitRecordZodSchema.parse(JSON.parse(text)) as VaultCommitRecord
  }

  async getAncestors(commitId: Blake3Seal): Promise<readonly Blake3Seal[]> {
    const res = await this.request(
      `/v1/vault/commits/${encodeURIComponent(commitId)}/ancestors`,
    )
    if (res.status === 404) return []
    if (!res.ok) {
      throw new Error(`Failed to fetch ancestors for '${commitId}': HTTP ${res.status}`)
    }
    const text = await res.text()
    const body = VaultAncestorsResponseZodSchema.parse(JSON.parse(text))
    return body.ancestors as Blake3Seal[]
  }

  async updateRefCas(input: {
    readonly name: string
    readonly kind: VaultRefKind
    readonly commitId: Blake3Seal
    readonly expectedCommitId: Blake3Seal | null
  }): Promise<VaultCasRefResult> {
    const res = await this.request(`/v1/vault/refs/${encodeURIComponent(input.name)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: input.kind,
        commitId: input.commitId,
        expectedCommitId: input.expectedCommitId,
      }),
    })
    if (res.status === 409) {
      const text = await res.text()
      return VaultCasRefResultZodSchema.parse(JSON.parse(text)) as VaultCasRefResult
    }
    if (!res.ok) {
      const msg = await res.text()
      throw new Error(`Failed CAS update on ref '${input.name}': HTTP ${res.status} ${msg}`)
    }
    const text = await res.text()
    return VaultCasRefResultZodSchema.parse(JSON.parse(text)) as VaultCasRefResult
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-spec-vault-protocol': SPEC_VAULT_SYNC_PROTOCOL,
    },
  })
}

export interface SpecVaultHttpHandlerOptions {
  readonly authToken?: string | undefined
}

/**
 * Web Standard Fetch handler (`(Request) => Promise<Response>`) exposing
 * any `SpecVaultStore` over `spec-vault-sync/v1` (Node, Workers, Hono, Deno).
 */
export function createSpecVaultHttpHandler(
  store: SpecVaultStore,
  options?: SpecVaultHttpHandlerOptions,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (options?.authToken) {
      const auth = request.headers.get('authorization')
      if (auth !== `Bearer ${options.authToken}`) {
        return jsonResponse({ error: 'UNAUTHORIZED' }, 401)
      }
    }

    const url = new URL(request.url)
    const pathname = url.pathname

    try {
      if (request.method === 'GET' && pathname === '/v1/vault/health') {
        const refs = await store.listRefs()
        return jsonResponse({
          ok: true,
          protocol: SPEC_VAULT_SYNC_PROTOCOL,
          refs: refs.length,
        })
      }

      if (request.method === 'GET' && pathname === '/v1/vault/refs') {
        const refs = await store.listRefs()
        return jsonResponse({ refs })
      }

      if (pathname.startsWith('/v1/vault/refs/')) {
        const encodedName = pathname.slice('/v1/vault/refs/'.length)
        const refName = decodeURIComponent(encodedName)
        if (!refName) {
          return jsonResponse({ error: 'INVALID_REF_NAME' }, 400)
        }

        if (request.method === 'GET') {
          const ref = await store.getRef(refName)
          if (!ref) return jsonResponse({ error: 'REF_NOT_FOUND' }, 404)
          return jsonResponse(ref)
        }

        if (request.method === 'POST') {
          const rawBody = await request.text()
          const body = VaultRefUpdateBodyZodSchema.parse(JSON.parse(rawBody))
          const kind = VaultRefKindZodSchema.parse(body.kind)
          if (typeof body.commitId !== 'string' || !B3_SEAL_RE.test(body.commitId)) {
            return jsonResponse({ error: 'INVALID_COMMIT_ID' }, 400)
          }
          const expectedCommitId =
            body.expectedCommitId === null || body.expectedCommitId === undefined
              ? null
              : typeof body.expectedCommitId === 'string' &&
                  B3_SEAL_RE.test(body.expectedCommitId)
                ? (body.expectedCommitId as Blake3Seal)
                : (() => {
                    throw new Error('INVALID_EXPECTED_COMMIT_ID')
                  })()

          const result = await store.updateRefCas({
            name: refName,
            kind,
            commitId: body.commitId as Blake3Seal,
            expectedCommitId,
          })
          return jsonResponse(result, result.ok ? 200 : 409)
        }
      }

      if (request.method === 'POST' && pathname === '/v1/vault/objects/missing') {
        const rawBody = await request.text()
        const body = VaultMissingBlobsBodyZodSchema.parse(JSON.parse(rawBody))
        if (!Array.isArray(body.digests)) {
          return jsonResponse({ error: 'INVALID_DIGESTS_LIST' }, 400)
        }
        const missing: Blake3Seal[] = []
        for (const item of body.digests) {
          if (typeof item !== 'string' || !B3_SEAL_RE.test(item)) {
            return jsonResponse({ error: `INVALID_DIGEST:${String(item)}` }, 400)
          }
          const seal = item as Blake3Seal
          if (!(await store.hasBlob(seal))) {
            missing.push(seal)
          }
        }
        return jsonResponse({ missing })
      }

      if (pathname.startsWith('/v1/vault/objects/')) {
        const digestRaw = decodeURIComponent(pathname.slice('/v1/vault/objects/'.length))
        if (!B3_SEAL_RE.test(digestRaw)) {
          return jsonResponse({ error: 'INVALID_DIGEST' }, 400)
        }
        const digest = digestRaw as Blake3Seal

        if (request.method === 'GET') {
          const blob = await store.getBlob(digest)
          if (!blob) return jsonResponse({ error: 'BLOB_NOT_FOUND' }, 404)
          const copy = new Uint8Array(blob.byteLength)
          copy.set(blob)
          return new Response(copy.buffer, {
            status: 200,
            headers: {
              'content-type': 'application/octet-stream',
              'x-spec-vault-protocol': SPEC_VAULT_SYNC_PROTOCOL,
            },
          })
        }

        if (request.method === 'PUT') {
          const bytes = new Uint8Array(await request.arrayBuffer())
          try {
            await store.putBlob(bytes, digest)
          } catch (error) {
            return jsonResponse(
              {
                error: 'BLOB_DIGEST_MISMATCH',
                detail: error instanceof Error ? error.message : String(error),
              },
              400,
            )
          }
          return jsonResponse({ ok: true, digest }, 201)
        }
      }

      if (request.method === 'POST' && pathname === '/v1/vault/commits') {
        const rawBody = await request.text()
        const commit = VaultCommitRecordZodSchema.parse(JSON.parse(rawBody)) as VaultCommitRecord
        await store.putCommit(commit)
        return jsonResponse({ ok: true, commitId: commit.commitId }, 201)
      }

      if (pathname.startsWith('/v1/vault/commits/')) {
        const tail = pathname.slice('/v1/vault/commits/'.length)
        if (request.method === 'GET' && tail.endsWith('/ancestors')) {
          const commitIdRaw = decodeURIComponent(
            tail.slice(0, tail.length - '/ancestors'.length),
          )
          if (!B3_SEAL_RE.test(commitIdRaw)) {
            return jsonResponse({ error: 'INVALID_COMMIT_ID' }, 400)
          }
          const ancestors = await store.getAncestors(commitIdRaw as Blake3Seal)
          return jsonResponse({ ancestors })
        }

        if (request.method === 'GET') {
          const commitIdRaw = decodeURIComponent(tail)
          if (!B3_SEAL_RE.test(commitIdRaw)) {
            return jsonResponse({ error: 'INVALID_COMMIT_ID' }, 400)
          }
          const commit = await store.getCommit(commitIdRaw as Blake3Seal)
          if (!commit) return jsonResponse({ error: 'COMMIT_NOT_FOUND' }, 404)
          return jsonResponse(commit)
        }
      }

      return jsonResponse({ error: 'NOT_FOUND' }, 404)
    } catch (error) {
      return jsonResponse(
        {
          error: 'INTERNAL_ERROR',
          detail: error instanceof Error ? error.message : String(error),
        },
        400,
      )
    }
  }
}
