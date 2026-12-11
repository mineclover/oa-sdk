import { z } from 'zod'
import {
  type AuthCredential,
  type AuthEngine,
  type AuthVaultOperation,
  attachCredentialToHeaders,
  extractCredentialFromHeaders,
} from '@oa-sdk/auth-gateway/auth'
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
const TEXT_ENCODER = new TextEncoder()
const MAX_MISSING_DIGESTS = 10_000
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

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

function isValidVaultRefName(name: string): boolean {
  if (!name || name.length > 256) return false
  if (CONTROL_CHAR_RE.test(name) || name.includes('\\')) return false
  if (name.startsWith('/') || name.endsWith('/')) return false
  return name.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

async function readBoundedErrorSnippet(res: Response, maxChars = 512): Promise<string> {
  try {
    const text = await res.text()
    if (!text) return ''
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
  } catch {
    return ''
  }
}

async function discardResponseBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel()
  } catch {
    // ignore cleanup error
  }
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    .join('; ')
}

function isDigestMismatchError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return /digest|mismatch|hash/i.test(msg)
}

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
  readonly authCredential?: AuthCredential | undefined
  readonly vaultKey?: string | undefined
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
  private readonly authCredential?: AuthCredential | undefined
  private readonly vaultKey?: string | undefined
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(options: HttpSpecVaultRemoteOptions) {
    this.remoteName = options.remoteName
    this.endpoint = options.endpoint.replace(/\/+$/, '')
    this.authToken = options.authToken
    this.authCredential = options.authCredential
    this.vaultKey = options.vaultKey
    this.timeoutMs = options.timeoutMs ?? 15_000
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
  }

  private async request(
    subpath: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers)
    if (this.authCredential) {
      attachCredentialToHeaders(headers, this.authCredential)
    } else if (this.authToken) {
      headers.set('authorization', `Bearer ${this.authToken}`)
    }
    if (this.vaultKey) {
      headers.set('x-vault-key', this.vaultKey)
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
      const detail = await readBoundedErrorSnippet(res)
      throw new VaultRemoteUnavailableError(
        `Remote vault health returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
      )
    }
    const text = await res.text()
    let parsed: ReturnType<typeof VaultHealthResponseZodSchema.safeParse>
    try {
      parsed = VaultHealthResponseZodSchema.safeParse(JSON.parse(text))
    } catch (error) {
      throw new Error(
        `Remote vault health returned malformed JSON (HTTP ${res.status}): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!parsed.success) {
      throw new Error(
        `Remote vault health returned invalid payload (HTTP ${res.status}): ${formatZodIssues(parsed.error)}`,
      )
    }
    return parsed.data
  }

  async listRefs(): Promise<readonly VaultRefRecord[]> {
    const res = await this.request('/v1/vault/refs')
    if (!res.ok) {
      const detail = await readBoundedErrorSnippet(res)
      throw new Error(`Failed to list remote refs: HTTP ${res.status}${detail ? ` ${detail}` : ''}`)
    }
    const text = await res.text()
    let parsed: ReturnType<typeof VaultRefsListResponseZodSchema.safeParse>
    try {
      parsed = VaultRefsListResponseZodSchema.safeParse(JSON.parse(text))
    } catch (error) {
      throw new Error(
        `Failed to parse remote refs JSON (HTTP ${res.status}): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!parsed.success) {
      throw new Error(
        `Invalid remote refs payload (HTTP ${res.status}): ${formatZodIssues(parsed.error)}`,
      )
    }
    return parsed.data.refs as VaultRefRecord[]
  }

  async getRef(name: string): Promise<VaultRefRecord | null> {
    const res = await this.request(`/v1/vault/refs/${encodeURIComponent(name)}`)
    if (res.status === 404) {
      await discardResponseBody(res)
      return null
    }
    if (!res.ok) {
      const detail = await readBoundedErrorSnippet(res)
      throw new Error(
        `Failed to get remote ref '${name}': HTTP ${res.status}${detail ? ` ${detail}` : ''}`,
      )
    }
    const text = await res.text()
    let parsed: ReturnType<typeof VaultRefRecordZodSchema.safeParse>
    try {
      parsed = VaultRefRecordZodSchema.safeParse(JSON.parse(text))
    } catch (error) {
      throw new Error(
        `Failed to parse remote ref '${name}' JSON (HTTP ${res.status}): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!parsed.success) {
      throw new Error(
        `Invalid remote ref '${name}' payload (HTTP ${res.status}): ${formatZodIssues(parsed.error)}`,
      )
    }
    return parsed.data as VaultRefRecord
  }

  async findMissingBlobs(digests: readonly Blake3Seal[]): Promise<readonly Blake3Seal[]> {
    if (digests.length === 0) return []
    const res = await this.request('/v1/vault/objects/missing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ digests }),
    })
    if (!res.ok) {
      const detail = await readBoundedErrorSnippet(res)
      throw new Error(
        `Failed to negotiate missing blobs: HTTP ${res.status}${detail ? ` ${detail}` : ''}`,
      )
    }
    const text = await res.text()
    let parsed: ReturnType<typeof VaultMissingBlobsResponseZodSchema.safeParse>
    try {
      parsed = VaultMissingBlobsResponseZodSchema.safeParse(JSON.parse(text))
    } catch (error) {
      throw new Error(
        `Failed to parse missing blobs JSON (HTTP ${res.status}): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!parsed.success) {
      throw new Error(
        `Invalid missing blobs payload (HTTP ${res.status}): ${formatZodIssues(parsed.error)}`,
      )
    }
    return parsed.data.missing as Blake3Seal[]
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
      const msg = await readBoundedErrorSnippet(res)
      throw new Error(`Failed to upload blob '${digest}': HTTP ${res.status}${msg ? ` ${msg}` : ''}`)
    }
    await discardResponseBody(res)
  }

  async getBlob(digest: Blake3Seal): Promise<Uint8Array | null> {
    const res = await this.request(`/v1/vault/objects/${encodeURIComponent(digest)}`)
    if (res.status === 404) {
      await discardResponseBody(res)
      return null
    }
    if (!res.ok) {
      const detail = await readBoundedErrorSnippet(res)
      throw new Error(
        `Failed to fetch blob '${digest}': HTTP ${res.status}${detail ? ` ${detail}` : ''}`,
      )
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
      const msg = await readBoundedErrorSnippet(res)
      throw new Error(
        `Failed to push commit '${commit.commitId}': HTTP ${res.status}${msg ? ` ${msg}` : ''}`,
      )
    }
    await discardResponseBody(res)
  }

  async getCommit(commitId: Blake3Seal): Promise<VaultCommitRecord | null> {
    const res = await this.request(`/v1/vault/commits/${encodeURIComponent(commitId)}`)
    if (res.status === 404) {
      await discardResponseBody(res)
      return null
    }
    if (!res.ok) {
      const detail = await readBoundedErrorSnippet(res)
      throw new Error(
        `Failed to fetch commit '${commitId}': HTTP ${res.status}${detail ? ` ${detail}` : ''}`,
      )
    }
    const text = await res.text()
    let parsed: ReturnType<typeof VaultCommitRecordZodSchema.safeParse>
    try {
      parsed = VaultCommitRecordZodSchema.safeParse(JSON.parse(text))
    } catch (error) {
      throw new Error(
        `Failed to parse commit '${commitId}' JSON (HTTP ${res.status}): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!parsed.success) {
      throw new Error(
        `Invalid commit '${commitId}' payload (HTTP ${res.status}): ${formatZodIssues(parsed.error)}`,
      )
    }
    return parsed.data as VaultCommitRecord
  }

  async getAncestors(commitId: Blake3Seal): Promise<readonly Blake3Seal[]> {
    const res = await this.request(
      `/v1/vault/commits/${encodeURIComponent(commitId)}/ancestors`,
    )
    if (res.status === 404) {
      await discardResponseBody(res)
      return []
    }
    if (!res.ok) {
      const detail = await readBoundedErrorSnippet(res)
      throw new Error(
        `Failed to fetch ancestors for '${commitId}': HTTP ${res.status}${detail ? ` ${detail}` : ''}`,
      )
    }
    const text = await res.text()
    let parsed: ReturnType<typeof VaultAncestorsResponseZodSchema.safeParse>
    try {
      parsed = VaultAncestorsResponseZodSchema.safeParse(JSON.parse(text))
    } catch (error) {
      throw new Error(
        `Failed to parse ancestors JSON for '${commitId}' (HTTP ${res.status}): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!parsed.success) {
      throw new Error(
        `Invalid ancestors payload for '${commitId}' (HTTP ${res.status}): ${formatZodIssues(parsed.error)}`,
      )
    }
    return parsed.data.ancestors as Blake3Seal[]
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
      let parsed: ReturnType<typeof VaultCasRefResultZodSchema.safeParse>
      try {
        parsed = VaultCasRefResultZodSchema.safeParse(JSON.parse(text))
      } catch (error) {
        throw new Error(
          `Failed to parse CAS conflict JSON on ref '${input.name}' (HTTP 409): ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (!parsed.success) {
        throw new Error(
          `Invalid CAS conflict payload on ref '${input.name}' (HTTP 409): ${formatZodIssues(parsed.error)}`,
        )
      }
      return parsed.data as VaultCasRefResult
    }
    if (!res.ok) {
      const msg = await readBoundedErrorSnippet(res)
      throw new Error(
        `Failed CAS update on ref '${input.name}': HTTP ${res.status}${msg ? ` ${msg}` : ''}`,
      )
    }
    const text = await res.text()
    let parsed: ReturnType<typeof VaultCasRefResultZodSchema.safeParse>
    try {
      parsed = VaultCasRefResultZodSchema.safeParse(JSON.parse(text))
    } catch (error) {
      throw new Error(
        `Failed to parse CAS response JSON on ref '${input.name}' (HTTP ${res.status}): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!parsed.success) {
      throw new Error(
        `Invalid CAS response payload on ref '${input.name}' (HTTP ${res.status}): ${formatZodIssues(parsed.error)}`,
      )
    }
    return parsed.data as VaultCasRefResult
  }
}

function jsonResponse(
  payload: unknown,
  status = 200,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-spec-vault-protocol': SPEC_VAULT_SYNC_PROTOCOL,
      ...(extraHeaders ?? {}),
    },
  })
}

export interface SpecVaultHttpHandlerOptions {
  /** Legacy static Bearer token (100% backward compatible). */
  readonly authToken?: string | undefined
  /** Unified multi-provider `AuthEngine` enforcing scopes (`vault:health|read|write|cas-ref`), `allowVaultKeys`, and `allowRefs`. */
  readonly auth?: AuthEngine | undefined
  /** Optional tenant/vault key bound to this store instance (falls back to `x-vault-key` header). */
  readonly vaultKey?: string | undefined
  readonly apiKeyHeader?: string | undefined
}

function classifyVaultRouteAuth(
  method: string,
  pathname: string,
): {
  readonly operation: AuthVaultOperation
  readonly requiredScopes: readonly string[]
  readonly refName?: string | undefined
} {
  if (method === 'GET' && pathname === '/v1/vault/health') {
    return { operation: 'health', requiredScopes: ['vault:health'] }
  }
  if (pathname.startsWith('/v1/vault/refs/')) {
    let refName: string | undefined
    try {
      refName = decodeURIComponent(pathname.slice('/v1/vault/refs/'.length))
    } catch {
      refName = undefined
    }
    if (method === 'POST') {
      return {
        operation: 'cas-ref',
        requiredScopes: refName ? ['vault:cas-ref', `vault:ref:${refName}`] : ['vault:cas-ref'],
        ...(refName ? { refName } : {}),
      }
    }
    return {
      operation: 'read',
      requiredScopes: ['vault:read'],
      ...(refName ? { refName } : {}),
    }
  }
  if (
    (method === 'PUT' && pathname.startsWith('/v1/vault/objects/')) ||
    (method === 'POST' && pathname === '/v1/vault/commits')
  ) {
    return { operation: 'write', requiredScopes: ['vault:write'] }
  }
  return { operation: 'read', requiredScopes: ['vault:read'] }
}

/**
 * Web Standard Fetch handler (`(Request) => Promise<Response>`) exposing
 * any `SpecVaultStore` over `spec-vault-sync/v1` (Node, Workers, Hono, Deno).
 */
export function createSpecVaultHttpHandler(
  store: SpecVaultStore,
  options?: SpecVaultHttpHandlerOptions,
): (request: Request) => Promise<Response> {
  const hasStaticAuthOption = options !== undefined && options.authToken !== undefined
  const expectedToken = options?.authToken ?? ''
  const authEngine = options?.auth

  return async (request: Request): Promise<Response> => {
    let pathname: string
    try {
      pathname = new URL(request.url).pathname
    } catch {
      return jsonResponse({ error: 'INVALID_URL' }, 400)
    }

    if (authEngine) {
      const credential = extractCredentialFromHeaders(request.headers, {
        apiKeyHeader: options?.apiKeyHeader,
      })
      const routeAuth = classifyVaultRouteAuth(request.method, pathname)
      const vaultKey =
        options?.vaultKey?.trim() ||
        request.headers.get('x-vault-key')?.trim() ||
        undefined
      // For cas-ref, require vault:cas-ref (or vault:write) and allow optional vault:ref:<name> restriction via vault.allowRefs/denyRefs
      const requiredAnyScopes =
        routeAuth.operation === 'cas-ref'
          ? ['vault:cas-ref', 'vault:write']
          : routeAuth.operation === 'health'
            ? ['vault:health', 'vault:read']
            : routeAuth.requiredScopes
      const decision = await authEngine.authenticateAndAuthorize(credential, {
        surface: 'vault',
        action: `${request.method} ${pathname}`,
        requiredAnyScopes,
        ...(vaultKey ? { tenant: vaultKey } : {}),
        resource: routeAuth.refName ? `vault:ref:${routeAuth.refName}` : pathname,
        vault: {
          operation: routeAuth.operation,
          ...(vaultKey ? { vaultKey } : {}),
          ...(routeAuth.refName ? { refName: routeAuth.refName } : {}),
        },
      })
      if (!decision.allowed) {
        const status = decision.httpStatus === 200 ? 403 : decision.httpStatus
        return jsonResponse(
          {
            error: decision.code ?? (status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN'),
            ...(decision.reason ? { detail: decision.reason } : {}),
            surface: 'vault',
          },
          status,
          status === 401 ? { 'www-authenticate': 'Bearer realm="spec-vault"' } : undefined,
        )
      }
    } else if (hasStaticAuthOption) {
      if (!expectedToken.trim()) {
        return jsonResponse({ error: 'UNAUTHORIZED' }, 401, {
          'www-authenticate': 'Bearer realm="spec-vault"',
        })
      }
      const auth = request.headers.get('authorization') ?? ''
      if (!constantTimeEquals(auth, `Bearer ${expectedToken}`)) {
        return jsonResponse({ error: 'UNAUTHORIZED' }, 401, {
          'www-authenticate': 'Bearer realm="spec-vault"',
        })
      }
    }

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
        if (!isValidVaultRefName(refName)) {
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
          let expectedCommitId: Blake3Seal | null
          if (body.expectedCommitId === null || body.expectedCommitId === undefined) {
            expectedCommitId = null
          } else if (
            typeof body.expectedCommitId === 'string' &&
            B3_SEAL_RE.test(body.expectedCommitId)
          ) {
            expectedCommitId = body.expectedCommitId as Blake3Seal
          } else {
            return jsonResponse({ error: 'INVALID_EXPECTED_COMMIT_ID' }, 400)
          }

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
        if (body.digests.length > MAX_MISSING_DIGESTS) {
          return jsonResponse(
            {
              error: 'TOO_MANY_DIGESTS',
              detail: `digests length ${body.digests.length} exceeds limit ${MAX_MISSING_DIGESTS}`,
            },
            400,
          )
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
            if (isDigestMismatchError(error)) {
              return jsonResponse(
                {
                  error: 'BLOB_DIGEST_MISMATCH',
                  detail: error instanceof Error ? error.message : String(error),
                },
                400,
              )
            }
            throw error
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
      if (error instanceof SyntaxError) {
        return jsonResponse({ error: 'INVALID_JSON', detail: error.message }, 400)
      }
      if (error instanceof URIError) {
        return jsonResponse({ error: 'INVALID_PATH_ENCODING', detail: error.message }, 400)
      }
      if (error instanceof z.ZodError) {
        return jsonResponse(
          { error: 'INVALID_PAYLOAD', detail: formatZodIssues(error) },
          400,
        )
      }
      return jsonResponse(
        {
          error: 'INTERNAL_ERROR',
          detail: error instanceof Error ? error.message : String(error),
        },
        500,
      )
    }
  }
}
