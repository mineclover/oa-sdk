/**
 * Pure Web-Standard Signed Permission Matrix, O(1) Compiled Deny/Allow Lookup Index,
 * Side-Effect-Free Dry-Run Diff Preview, `cacheEpoch` 0ms Invalidation Authority,
 * and Pass-1 Gateway AOP Aspect (`@oa-sdk/auth-gateway/matrix`).
 *
 * Adapted from `central-auth-test` (`@central-auth/core/matrix` + `BitmapAuthority`):
 *   - `PermissionMatrixEntry`: `(tenantId | subjectType(role|user) | subjectId | resourceType | action | surface) -> allow | deny`
 *   - `signPermissionMatrix` / `verifyPermissionMatrix`: WebCrypto HMAC-SHA256 with `previousSecrets` key rotation
 *   - `compileMatrixDenyIndex` / `isDeniedByMatrixIndex`: O(1) Set lookup with wildcard tenant/surface matching
 *   - `previewMatrixDiff`: zero-side-effect diff preview with high-blast-radius warnings (`role_wide_deny`)
 *   - `PermissionMatrixAuthority`: hot-swappable matrix store with monotonic `cacheEpoch` & tamper fail-closed (`503`)
 *   - `createMatrixPermissionAspect`: `AOP_ORDER.PASS1_MATRIX = 22` Aspect with 0 external ReBAC RPCs
 *
 * ZERO `node:*` imports, ZERO `Buffer`.
 */

import { AOP_ORDER, type AopAspect, type AopJoinPoint, type AopPointcut } from './aop.js'
import {
  AUTHZ_ATTR_DENY_REASON,
  AUTHZ_ATTR_PASS_LAYER,
  AUTHZ_ATTR_REBAC_CALLED,
} from './coord-index.js'
import {
  constantTimeEqualStrings,
  webCryptoHmacSha256Hex,
  webCryptoSha256Hex,
} from './primitives.js'

export interface PermissionMatrixEntry {
  readonly tenantId?: string | undefined
  readonly subjectType: 'role' | 'user'
  readonly subjectId: string
  readonly resourceType: string
  readonly action: string
  readonly surface?: string | undefined
  readonly effect: 'allow' | 'deny'
}

export interface SignedPermissionMatrixDocument {
  readonly serviceId: string
  readonly schemaVersion: string
  readonly revision: number
  readonly etag: string
  readonly updatedAt: string
  readonly updatedBy: string
  readonly entries: readonly PermissionMatrixEntry[]
  readonly signature: string
}

export type UnsignedPermissionMatrixDocument = Omit<SignedPermissionMatrixDocument, 'signature'>

export interface PermissionMatrixQuery {
  readonly userId?: string | undefined
  readonly roles?: readonly string[] | undefined
  readonly tenantId?: string | undefined
  readonly resourceType: string
  readonly action: string
  readonly surface?: string | undefined
}

export interface PermissionMatrixEvalResult {
  readonly denied: boolean
  readonly allowed: boolean
  readonly matchedEffect: 'deny' | 'allow' | 'none'
  readonly cacheEpoch: number
}

export interface MatrixDiffChangeEntry {
  readonly tenantId?: string | undefined
  readonly subjectType: 'role' | 'user'
  readonly subjectId: string
  readonly resourceType: string
  readonly action: string
  readonly surface: string
  readonly beforeEffect: 'allow' | 'deny'
  readonly afterEffect: 'allow' | 'deny'
}

export interface PermissionMatrixDiffPreview {
  readonly serviceId?: string | undefined
  readonly currentEntryCount: number
  readonly candidateEntryCount: number
  readonly addedEntries: readonly PermissionMatrixEntry[]
  readonly removedEntries: readonly PermissionMatrixEntry[]
  readonly changedEntries: readonly MatrixDiffChangeEntry[]
  readonly summary: {
    readonly addedCount: number
    readonly removedCount: number
    readonly changedCount: number
    readonly newlyDeniedCount: number
    readonly newlyAllowedCount: number
  }
  readonly warnings: readonly string[]
}

export class MatrixPermissionError extends Error {
  readonly code: 'MATRIX_DENIED' | 'MATRIX_NOT_ALLOWED' | 'MATRIX_TAMPERED' | 'MATRIX_STALE_REVISION'
  readonly httpStatus: 403 | 409 | 503
  readonly jsonRpcCode: number

  constructor(params: {
    readonly code: 'MATRIX_DENIED' | 'MATRIX_NOT_ALLOWED' | 'MATRIX_TAMPERED' | 'MATRIX_STALE_REVISION'
    readonly message: string
  }) {
    super(params.message)
    this.name = 'MatrixPermissionError'
    this.code = params.code
    this.httpStatus =
      params.code === 'MATRIX_TAMPERED'
        ? 503
        : params.code === 'MATRIX_STALE_REVISION'
          ? 409
          : 403
    this.jsonRpcCode = this.httpStatus === 503 ? -32053 : -32003
  }
}

// ============================================================================
// Canonical Normalization, Signing & Verification
// ============================================================================

function normalizeMatrixEntry(entry: PermissionMatrixEntry): PermissionMatrixEntry {
  return {
    ...(entry.tenantId && entry.tenantId !== '*' ? { tenantId: entry.tenantId.trim() } : {}),
    subjectType: entry.subjectType,
    subjectId: entry.subjectId.trim(),
    resourceType: entry.resourceType.trim(),
    action: entry.action.trim(),
    surface: entry.surface?.trim() || '*',
    effect: entry.effect,
  }
}

function matrixEntryKey(entry: PermissionMatrixEntry): string {
  return `${entry.tenantId ?? '*'}|${entry.subjectType}|${entry.subjectId}|${entry.resourceType}|${entry.action}|${entry.surface ?? '*'}`
}

function canonicalMatrixPayload(doc: UnsignedPermissionMatrixDocument): string {
  const normalizedEntries = doc.entries
    .map(normalizeMatrixEntry)
    .sort((a, b) =>
      `${matrixEntryKey(a)}|${a.effect}`.localeCompare(`${matrixEntryKey(b)}|${b.effect}`),
    )
  return JSON.stringify({
    serviceId: doc.serviceId,
    schemaVersion: doc.schemaVersion,
    revision: doc.revision,
    etag: doc.etag,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
    entries: normalizedEntries,
  })
}

export async function computeMatrixEtag(
  entries: readonly PermissionMatrixEntry[],
  revision: number,
): Promise<string> {
  const normalized = entries
    .map(normalizeMatrixEntry)
    .sort((a, b) =>
      `${matrixEntryKey(a)}|${a.effect}`.localeCompare(`${matrixEntryKey(b)}|${b.effect}`),
    )
  const digest = await webCryptoSha256Hex(JSON.stringify({ revision, entries: normalized }))
  return `W/"mx-${revision}-${digest.slice(0, 16)}"`
}

export async function signPermissionMatrix(
  doc: UnsignedPermissionMatrixDocument,
  secret: string | Uint8Array,
): Promise<SignedPermissionMatrixDocument> {
  const signature = await webCryptoHmacSha256Hex(secret, canonicalMatrixPayload(doc))
  return {
    ...doc,
    entries: doc.entries.map(normalizeMatrixEntry),
    signature,
  }
}

export async function verifyPermissionMatrix(
  doc: SignedPermissionMatrixDocument,
  secret: string | Uint8Array,
  previousSecrets: readonly (string | Uint8Array)[] = [],
): Promise<{ readonly valid: boolean; readonly reason?: string | undefined }> {
  if (!doc || !doc.serviceId || !doc.signature || !Array.isArray(doc.entries)) {
    return { valid: false, reason: 'Malformed SignedPermissionMatrixDocument.' }
  }
  const { signature, ...unsigned } = doc
  const payload = canonicalMatrixPayload(unsigned)
  const candidates = [secret, ...previousSecrets]
  for (const candidate of candidates) {
    const expected = await webCryptoHmacSha256Hex(candidate, payload)
    if (constantTimeEqualStrings(expected, signature)) {
      return { valid: true }
    }
  }
  return { valid: false, reason: 'Permission matrix HMAC-SHA256 signature mismatch.' }
}

// ============================================================================
// O(1) Compiled Deny / Allow Matrix Indices
// ============================================================================

function compileEffectIndex(
  entries: readonly PermissionMatrixEntry[],
  targetEffect: 'allow' | 'deny',
  tenantId?: string,
): ReadonlySet<string> {
  const index = new Set<string>()
  for (const raw of entries) {
    if (raw.effect !== targetEffect) continue
    const entry = normalizeMatrixEntry(raw)
    const entryTenant = entry.tenantId && entry.tenantId !== '*' ? entry.tenantId : '*'
    if (tenantId && entryTenant !== '*' && entryTenant !== tenantId) {
      continue
    }
    const surface = entry.surface ?? '*'
    index.add(
      `${entryTenant}|${entry.subjectType}|${entry.subjectId}|${entry.resourceType}|${entry.action}|${surface}`,
    )
  }
  return index
}

/** Compiles matrix `deny` entries into an O(1) lookup set scoped optionally to a tenant. */
export function compileMatrixDenyIndex(
  entries: readonly PermissionMatrixEntry[],
  tenantId?: string,
): ReadonlySet<string> {
  return compileEffectIndex(entries, 'deny', tenantId)
}

/** Compiles matrix `allow` entries into an O(1) lookup set scoped optionally to a tenant. */
export function compileMatrixAllowIndex(
  entries: readonly PermissionMatrixEntry[],
  tenantId?: string,
): ReadonlySet<string> {
  return compileEffectIndex(entries, 'allow', tenantId)
}

function matchesCompiledIndex(
  index: ReadonlySet<string>,
  query: PermissionMatrixQuery,
): boolean {
  if (index.size === 0) return false
  const tenantKeys =
    query.tenantId && query.tenantId !== '*' ? ['*', query.tenantId] : ['*']
  const surfaceKeys =
    query.surface && query.surface !== '*' ? ['*', query.surface] : ['*']
  const resourceKeys =
    query.resourceType !== '*' ? ['*', query.resourceType] : ['*']
  const actionKeys = query.action !== '*' ? ['*', query.action] : ['*']

  for (const tenantKey of tenantKeys) {
    for (const surfKey of surfaceKeys) {
      for (const resKey of resourceKeys) {
        for (const actKey of actionKeys) {
          if (
            query.userId &&
            index.has(`${tenantKey}|user|${query.userId}|${resKey}|${actKey}|${surfKey}`)
          ) {
            return true
          }
          if (index.has(`${tenantKey}|user|*|${resKey}|${actKey}|${surfKey}`)) {
            return true
          }
          if (query.roles) {
            for (const role of query.roles) {
              if (index.has(`${tenantKey}|role|${role}|${resKey}|${actKey}|${surfKey}`)) {
                return true
              }
            }
          }
        }
      }
    }
  }
  return false
}

/** Checks whether a query matches any rule in a compiled O(1) deny index. */
export function isDeniedByMatrixIndex(
  denyIndex: ReadonlySet<string>,
  query: PermissionMatrixQuery,
): boolean {
  return matchesCompiledIndex(denyIndex, query)
}

/** Checks whether a query matches any rule in a compiled O(1) allow index. */
export function isAllowedByMatrixIndex(
  allowIndex: ReadonlySet<string>,
  query: PermissionMatrixQuery,
): boolean {
  return matchesCompiledIndex(allowIndex, query)
}

// ============================================================================
// Side-Effect-Free Dry-Run Diff Preview
// ============================================================================

export function previewMatrixDiff(
  prev: readonly PermissionMatrixEntry[],
  next: readonly PermissionMatrixEntry[],
  options?: { readonly serviceId?: string | undefined },
): PermissionMatrixDiffPreview {
  const prevMap = new Map<string, PermissionMatrixEntry>()
  for (const e of prev) {
    const n = normalizeMatrixEntry(e)
    prevMap.set(matrixEntryKey(n), n)
  }
  const nextMap = new Map<string, PermissionMatrixEntry>()
  for (const e of next) {
    const n = normalizeMatrixEntry(e)
    nextMap.set(matrixEntryKey(n), n)
  }

  const addedEntries: PermissionMatrixEntry[] = []
  const removedEntries: PermissionMatrixEntry[] = []
  const changedEntries: MatrixDiffChangeEntry[] = []
  const warnings: string[] = []
  let newlyDeniedCount = 0
  let newlyAllowedCount = 0

  for (const [key, cand] of nextMap.entries()) {
    const old = prevMap.get(key)
    if (!old) {
      addedEntries.push(cand)
      if (cand.effect === 'deny') newlyDeniedCount += 1
      else newlyAllowedCount += 1
    } else if (old.effect !== cand.effect) {
      changedEntries.push({
        ...(cand.tenantId ? { tenantId: cand.tenantId } : {}),
        subjectType: cand.subjectType,
        subjectId: cand.subjectId,
        resourceType: cand.resourceType,
        action: cand.action,
        surface: cand.surface ?? '*',
        beforeEffect: old.effect,
        afterEffect: cand.effect,
      })
      if (cand.effect === 'deny') newlyDeniedCount += 1
      else newlyAllowedCount += 1
    }

    if (cand.subjectType === 'role' && cand.effect === 'deny') {
      warnings.push(`role_wide_deny:${cand.subjectId}:${cand.resourceType}.${cand.action}`)
    }
    if (!cand.tenantId && cand.effect === 'deny') {
      warnings.push(`global_tenant_deny:${cand.subjectType}:${cand.subjectId}:${cand.resourceType}.${cand.action}`)
    }
  }

  for (const [key, old] of prevMap.entries()) {
    if (!nextMap.has(key)) {
      removedEntries.push(old)
    }
  }

  return {
    ...(options?.serviceId ? { serviceId: options.serviceId } : {}),
    currentEntryCount: prevMap.size,
    candidateEntryCount: nextMap.size,
    addedEntries,
    removedEntries,
    changedEntries,
    summary: {
      addedCount: addedEntries.length,
      removedCount: removedEntries.length,
      changedCount: changedEntries.length,
      newlyDeniedCount,
      newlyAllowedCount,
    },
    warnings,
  }
}

// ============================================================================
// Hot-Swappable Runtime Matrix Authority (`cacheEpoch` 0ms Invalidation)
// ============================================================================

export class PermissionMatrixAuthority {
  readonly serviceId: string
  private entries: readonly PermissionMatrixEntry[] = []
  private denyIndex: ReadonlySet<string> = new Set()
  private allowIndex: ReadonlySet<string> = new Set()
  private cacheEpoch = 0
  private currentRevision = 0
  private currentEtag?: string | undefined

  constructor(options: {
    readonly serviceId: string
    readonly initialEntries?: readonly PermissionMatrixEntry[] | undefined
  }) {
    this.serviceId = options.serviceId
    if (options.initialEntries && options.initialEntries.length > 0) {
      this.replaceEntries(options.initialEntries)
    }
  }

  getCacheEpoch(): number {
    return this.cacheEpoch
  }

  getRevision(): number {
    return this.currentRevision
  }

  getEtag(): string | undefined {
    return this.currentEtag
  }

  getEntries(): readonly PermissionMatrixEntry[] {
    return this.entries
  }

  /** Atomically replaces active entries, recompiles O(1) indices, and increments `cacheEpoch`. */
  replaceEntries(nextEntries: readonly PermissionMatrixEntry[]): number {
    const normalized = nextEntries.map(normalizeMatrixEntry)
    this.entries = normalized
    this.denyIndex = compileMatrixDenyIndex(normalized)
    this.allowIndex = compileMatrixAllowIndex(normalized)
    this.cacheEpoch += 1
    return this.cacheEpoch
  }

  /**
   * Verifies a `SignedPermissionMatrixDocument` fail-closed before hot-swapping.
   * Rejects tampered signatures (`503 MATRIX_TAMPERED`) and revision regressions (`409`).
   */
  async applySignedDocument(
    doc: SignedPermissionMatrixDocument,
    secret: string | Uint8Array,
    options?: {
      readonly previousSecrets?: readonly (string | Uint8Array)[] | undefined
      readonly allowSameRevision?: boolean | undefined
    },
  ): Promise<{ readonly cacheEpoch: number; readonly revision: number }> {
    if (doc.serviceId !== this.serviceId) {
      throw new MatrixPermissionError({
        code: 'MATRIX_TAMPERED',
        message: `Matrix serviceId mismatch: expected '${this.serviceId}', got '${doc.serviceId}'.`,
      })
    }
    const verified = await verifyPermissionMatrix(doc, secret, options?.previousSecrets)
    if (!verified.valid) {
      throw new MatrixPermissionError({
        code: 'MATRIX_TAMPERED',
        message: verified.reason ?? 'Permission matrix signature invalid (fail-closed).',
      })
    }
    if (
      doc.revision < this.currentRevision ||
      (!options?.allowSameRevision && this.currentRevision > 0 && doc.revision === this.currentRevision)
    ) {
      throw new MatrixPermissionError({
        code: 'MATRIX_STALE_REVISION',
        message: `Stale matrix revision ${doc.revision} (current revision: ${this.currentRevision}).`,
      })
    }
    this.currentRevision = doc.revision
    this.currentEtag = doc.etag
    const cacheEpoch = this.replaceEntries(doc.entries)
    return { cacheEpoch, revision: this.currentRevision }
  }

  previewDiff(candidateEntries: readonly PermissionMatrixEntry[]): PermissionMatrixDiffPreview {
    return previewMatrixDiff(this.entries, candidateEntries, { serviceId: this.serviceId })
  }

  evaluate(query: PermissionMatrixQuery): PermissionMatrixEvalResult {
    // Deny always takes precedence over Allow
    if (isDeniedByMatrixIndex(this.denyIndex, query)) {
      return { denied: true, allowed: false, matchedEffect: 'deny', cacheEpoch: this.cacheEpoch }
    }
    if (isAllowedByMatrixIndex(this.allowIndex, query)) {
      return { denied: false, allowed: true, matchedEffect: 'allow', cacheEpoch: this.cacheEpoch }
    }
    return { denied: false, allowed: false, matchedEffect: 'none', cacheEpoch: this.cacheEpoch }
  }
}

// ============================================================================
// Pass-1 Permission Matrix AOP Aspect (`AOP_ORDER.PASS1_MATRIX = 22`)
// ============================================================================

export type MatrixEnforcementPolicy = 'deny-override' | 'default-deny'

export interface CreateMatrixPermissionAspectOptions<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly authority: PermissionMatrixAuthority
  /**
   * - `'deny-override'` (default): explicit `deny` entries short-circuit `403`; unmatched queries continue to inner aspects.
   * - `'default-deny'`: requires an explicit `allow` entry (and no `deny` entry); unmatched queries fail closed `403`.
   */
  readonly policy?: MatrixEnforcementPolicy | undefined
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
  readonly skip?: ((jp: AopJoinPoint<TInput, TMeta>) => boolean) | undefined
  readonly resolveQuery: (jp: AopJoinPoint<TInput, TMeta>) => PermissionMatrixQuery | null | undefined
  readonly onDenied?: ((
    jp: AopJoinPoint<TInput, TMeta>,
    error: MatrixPermissionError,
  ) => Promise<TResult> | TResult) | undefined
}

/**
 * Pass-1 O(1) Signed Permission Matrix AOP Aspect (`AOP_ORDER.PASS1_MATRIX = 22`).
 * Supports instant kill-switch revocations (`deny-override`) or strict allowlist enforcement
 * (`default-deny`) with zero external DB/ReBAC roundtrips.
 */
export function createMatrixPermissionAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateMatrixPermissionAspectOptions<TInput, TResult, TMeta>,
): AopAspect<TInput, TResult, TMeta> {
  const mode = options.policy ?? 'deny-override'

  return {
    id: options.id ?? 'pass1:permission-matrix',
    description: `Pass 1 O(1) Permission Matrix guard (${options.authority.serviceId}, mode=${mode})`,
    order: options.order ?? AOP_ORDER.PASS1_MATRIX,
    failOpen: false,
    ...(options.pointcut ? { pointcut: options.pointcut } : {}),
    async around(jp, proceed) {
      if (options.skip?.(jp)) {
        return proceed()
      }

      const query = options.resolveQuery(jp)
      if (!query) {
        return proceed()
      }

      const result = options.authority.evaluate(query)
      jp.attributes[AUTHZ_ATTR_PASS_LAYER] = 'pass1_matrix'
      if (jp.attributes[AUTHZ_ATTR_REBAC_CALLED] === undefined) {
        jp.attributes[AUTHZ_ATTR_REBAC_CALLED] = false
      }

      if (result.denied) {
        jp.attributes[AUTHZ_ATTR_DENY_REASON] = 'MATRIX_DENIED'
        const err = new MatrixPermissionError({
          code: 'MATRIX_DENIED',
          message: `Access explicitly denied by Permission Matrix for '${query.resourceType}.${query.action}'.`,
        })
        if (options.onDenied) return await options.onDenied(jp, err)
        throw err
      }

      if (mode === 'default-deny' && !result.allowed) {
        jp.attributes[AUTHZ_ATTR_DENY_REASON] = 'MATRIX_NOT_ALLOWED'
        const err = new MatrixPermissionError({
          code: 'MATRIX_NOT_ALLOWED',
          message: `No matching 'allow' entry in Permission Matrix for '${query.resourceType}.${query.action}'.`,
        })
        if (options.onDenied) return await options.onDenied(jp, err)
        throw err
      }

      return proceed()
    },
  }
}
