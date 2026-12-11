/**
 * Pure Web-Standard `qa-sdk` Coordinate Compression, PartialBinder, DisjointUnionIndex,
 * Shard-Scoped Permission Index (`ScopedDisjointPermissionIndex`), WebCrypto HMAC-SHA256
 * `VersionedBitmap`, and Pass-1 O(1) Gateway AOP Aspect (`@oa-sdk/auth-gateway/coord-index`).
 *
 * Principles adapted from `qa-sdk` (`weighted-index` + `permission-engine`) and `central-auth-test`:
 *   1. Mixed-radix 1-based coordinate encoding: `address = Σ (coord[i] - 1) * stride[i]`.
 *   2. `PartialBinder`: pre-binds fixed context axes (`org`, `service`, `env`, `surface`) once
 *      into a cached `baseOffset` so per-request address resolution is O(k_free).
 *   3. `DisjointUnionIndex` + `ScopedDisjointPermissionIndex`: removes `(org, service)` from
 *      Cartesian multiplication into shard prefixes (`shard:<serviceId>[::<org>]`) to block
 *      cross-tenant replay (`shard_scope_mismatch`) and allocates ONLY declared `[surface × action]`
 *      slices per `resourceType` so undeclared combinations fail closed as Structural Zero.
 *   4. `VersionedBitmap`: pure WebCrypto HMAC-SHA256 signed bitmap with `schemaVersion` pinning,
 *      TTL expiry, and `previousSecrets` dual-accept key rotation.
 *
 * ZERO `node:*` imports, ZERO `Buffer`.
 */

import { AOP_ORDER, type AopAspect, type AopJoinPoint, type AopPointcut } from './aop.js'
import {
  bytesToHex,
  constantTimeEqualStrings,
  decodeBase64Url,
  encodeBase64Url,
  webCryptoHmacSha256Hex,
} from './primitives.js'

export const AUTHZ_ATTR_PASS_LAYER = 'oa.authz.passLayer' as const
export const AUTHZ_ATTR_REBAC_CALLED = 'oa.authz.rebacCalled' as const
export const AUTHZ_ATTR_LIFECYCLE_STATE = 'oa.authz.lifecycleState' as const
export const AUTHZ_ATTR_DENY_REASON = 'oa.authz.denyReason' as const

// ============================================================================
// Errors
// ============================================================================

export type CoordPermissionFailureCode =
  | 'STRUCTURAL_ZERO'
  | 'BITMAP_MISSING'
  | 'BITMAP_INVALID_FORMAT'
  | 'BITMAP_EXPIRED'
  | 'BITMAP_SIGNATURE_MISMATCH'
  | 'SHARD_SCOPE_MISMATCH'
  | 'SCHEMA_VERSION_MISMATCH'
  | 'BITMAP_PERMISSION_DENIED'
  | 'BITMAP_TIER_MISSING'
  | 'BITMAP_TIER_STALE_EPOCH'
  | 'BITMAP_DENIED_BY_REVOCATION'
  | 'BITMAP_DENIED_BY_CEILING'

export class CoordPermissionError extends Error {
  readonly code: CoordPermissionFailureCode
  readonly httpStatus: 401 | 403 | 503
  readonly jsonRpcCode: number
  readonly tierId?: string | undefined

  constructor(params: {
    readonly code: CoordPermissionFailureCode
    readonly message: string
    readonly httpStatus?: 401 | 403 | 503 | undefined
    readonly tierId?: string | undefined
  }) {
    super(params.message)
    this.name = 'CoordPermissionError'
    this.code = params.code
    this.tierId = params.tierId
    this.httpStatus =
      params.httpStatus ??
      (params.code === 'BITMAP_EXPIRED' ||
      params.code === 'SCHEMA_VERSION_MISMATCH' ||
      params.code === 'BITMAP_TIER_STALE_EPOCH'
        ? 401
        : params.code === 'BITMAP_SIGNATURE_MISMATCH'
          ? 503
          : 403)
    this.jsonRpcCode = this.httpStatus === 401 ? -32001 : this.httpStatus === 503 ? -32053 : -32003
  }
}

// ============================================================================
// 1. Mixed-Radix `WeightedIndex`
// ============================================================================

export class WeightedIndex {
  readonly shape: readonly number[]
  readonly strides: readonly number[]
  readonly size: number
  readonly labels?: readonly string[] | undefined

  constructor(shape: readonly number[], labels?: readonly string[]) {
    if (shape.length === 0) {
      throw new Error('WeightedIndex requires at least one positive dimension.')
    }
    if (labels && labels.length !== shape.length) {
      throw new Error(
        `WeightedIndex labels length (${labels.length}) must match shape length (${shape.length}).`,
      )
    }

    const cleanShape: number[] = []
    for (const dim of shape) {
      if (!Number.isInteger(dim) || dim < 1) {
        throw new Error(`WeightedIndex dimension must be a positive integer; got '${dim}'.`)
      }
      cleanShape.push(dim)
    }

    const strides = new Array<number>(cleanShape.length)
    let acc = 1
    for (let i = cleanShape.length - 1; i >= 0; i -= 1) {
      strides[i] = acc
      acc *= cleanShape[i]!
      if (!Number.isSafeInteger(acc)) {
        throw new Error('WeightedIndex address space exceeds Number.MAX_SAFE_INTEGER.')
      }
    }

    this.shape = cleanShape
    this.strides = strides
    this.size = acc
    this.labels = labels ? [...labels] : undefined
  }

  /** Encodes 1-based coordinates `[1..shape[i]]` into a 0-based flat integer address. */
  encode(coords: readonly number[]): number {
    if (coords.length !== this.shape.length) {
      throw new Error(
        `WeightedIndex.encode expected ${this.shape.length} coordinates, got ${coords.length}.`,
      )
    }
    let addr = 0
    for (let i = 0; i < coords.length; i += 1) {
      const c = coords[i]!
      const limit = this.shape[i]!
      if (!Number.isInteger(c) || c < 1 || c > limit) {
        throw new Error(
          `Coordinate out of bounds at axis ${i}: expected 1..${limit}, got '${c}'.`,
        )
      }
      addr += (c - 1) * this.strides[i]!
    }
    return addr
  }

  /** Decodes a 0-based flat integer address back into 1-based coordinates. */
  decodeCoords(address: number): number[] {
    if (!Number.isInteger(address) || address < 0 || address >= this.size) {
      throw new Error(`Address out of bounds: expected 0..${this.size - 1}, got '${address}'.`)
    }
    const coords = new Array<number>(this.shape.length)
    let rem = address
    for (let i = 0; i < this.shape.length; i += 1) {
      const stride = this.strides[i]!
      const zeroBased = Math.floor(rem / stride)
      rem %= stride
      coords[i] = zeroBased + 1
    }
    return coords
  }

  /** Alias for `decodeCoords(address)` (`qa-sdk` `WeightedIndex.decode` parity). */
  decode(address: number): number[] {
    return this.decodeCoords(address)
  }
}

// ============================================================================
// 2. Sum-Type `DisjointUnionIndex`
// ============================================================================

export interface DisjointUnionVariant {
  readonly kind: string
  readonly shape: readonly number[]
  readonly labels?: readonly string[] | undefined
}

interface DisjointUnionRange {
  readonly kind: string
  readonly index: WeightedIndex
  readonly offset: number
  readonly size: number
}

export class DisjointUnionIndex {
  private readonly rangeByKind: ReadonlyMap<string, DisjointUnionRange>
  private readonly orderedRanges: readonly DisjointUnionRange[]
  readonly totalSize: number
  readonly kinds: readonly string[]

  constructor(variants: readonly DisjointUnionVariant[]) {
    if (variants.length === 0) {
      throw new Error('DisjointUnionIndex requires at least one variant.')
    }
    const map = new Map<string, DisjointUnionRange>()
    const ordered: DisjointUnionRange[] = []
    let offset = 0

    for (const v of variants) {
      const kind = v.kind.trim()
      if (!kind || map.has(kind)) {
        throw new Error(`Invalid or duplicate DisjointUnionIndex kind '${v.kind}'.`)
      }
      const index = new WeightedIndex(v.shape, v.labels)
      const entry: DisjointUnionRange = { kind, index, offset, size: index.size }
      map.set(kind, entry)
      ordered.push(entry)
      offset += index.size
    }

    this.rangeByKind = map
    this.orderedRanges = ordered
    this.totalSize = offset
    this.kinds = ordered.map((r) => r.kind)
  }

  hasKind(kind: string): boolean {
    return this.rangeByKind.has(kind)
  }

  rangeOf(kind: string): readonly [number, number] {
    const r = this.rangeByKind.get(kind)
    if (!r) {
      throw new CoordPermissionError({
        code: 'STRUCTURAL_ZERO',
        message: `Unknown union kind '${kind}'. Declared kinds: [${this.kinds.join(', ')}].`,
      })
    }
    return [r.offset, r.offset + r.size - 1]
  }

  encode(kind: string, coords: readonly number[]): number {
    const r = this.rangeByKind.get(kind)
    if (!r) {
      throw new CoordPermissionError({
        code: 'STRUCTURAL_ZERO',
        message: `Unknown union kind '${kind}'. Declared kinds: [${this.kinds.join(', ')}].`,
      })
    }
    return r.offset + r.index.encode(coords)
  }

  decode(address: number): { readonly kind: string; readonly coords: readonly number[] } {
    if (!Number.isInteger(address) || address < 0 || address >= this.totalSize) {
      throw new Error(`DisjointUnionIndex address out of range: '${address}'.`)
    }
    // Binary search on ascending offsets
    let lo = 0
    let hi = this.orderedRanges.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const range = this.orderedRanges[mid]!
      if (address < range.offset) {
        hi = mid - 1
      } else if (address >= range.offset + range.size) {
        lo = mid + 1
      } else {
        return { kind: range.kind, coords: range.index.decodeCoords(address - range.offset) }
      }
    }
    throw new Error(`DisjointUnionIndex failed to locate range for address '${address}'.`)
  }
}

// ============================================================================
// 3. Bitmask Primitives (Zero-Dependency `Uint8Array`)
// ============================================================================

export function createBitMask(totalBits: number): Uint8Array {
  if (!Number.isInteger(totalBits) || totalBits < 1) {
    throw new Error(`Bitmask totalBits must be a positive integer; got '${totalBits}'.`)
  }
  return new Uint8Array(Math.ceil(totalBits / 8))
}

export function setBit(mask: Uint8Array, address: number): void {
  const byteIdx = address >>> 3
  if (byteIdx < 0 || byteIdx >= mask.length) {
    throw new Error(`Bit address ${address} out of mask bounds (${mask.length * 8} bits).`)
  }
  mask[byteIdx] = mask[byteIdx]! | (1 << (address & 7))
}

export function clearBit(mask: Uint8Array, address: number): void {
  const byteIdx = address >>> 3
  if (byteIdx < 0 || byteIdx >= mask.length) return
  mask[byteIdx] = mask[byteIdx]! & ~(1 << (address & 7))
}

export function hasBit(mask: Uint8Array, address: number): boolean {
  if (address < 0) return false
  const byteIdx = address >>> 3
  if (byteIdx >= mask.length) return false
  return (mask[byteIdx]! & (1 << (address & 7))) !== 0
}

export function buildBitMask(totalBits: number, addresses: readonly number[]): Uint8Array {
  const mask = createBitMask(totalBits)
  for (const addr of addresses) {
    setBit(mask, addr)
  }
  return mask
}

export function popcountBitMask(mask: Uint8Array): number {
  let count = 0
  for (let i = 0; i < mask.length; i += 1) {
    let b = mask[i]!
    while (b !== 0) {
      b &= b - 1
      count += 1
    }
  }
  return count
}

export function bitMaskAnd(a: Uint8Array, b: Uint8Array): Uint8Array {
  const len = Math.min(a.length, b.length)
  const out = new Uint8Array(len)
  for (let i = 0; i < len; i += 1) {
    out[i] = a[i]! & b[i]!
  }
  return out
}

export function bitMaskOr(a: Uint8Array, b: Uint8Array): Uint8Array {
  const len = Math.max(a.length, b.length)
  const out = new Uint8Array(len)
  for (let i = 0; i < len; i += 1) {
    out[i] = (a[i] ?? 0) | (b[i] ?? 0)
  }
  return out
}

/** Subtracts set bits in `b` from `a`: returns `a & ~b` (used to apply Hot deny/revocation masks). */
export function bitMaskAndNot(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length)
  for (let i = 0; i < a.length; i += 1) {
    out[i] = a[i]! & ~(b[i] ?? 0)
  }
  return out
}

/** Bitwise complement of `mask` constrained strictly to `totalBits` (unused tail bits stay 0). */
export function bitMaskNot(mask: Uint8Array, totalBits: number): Uint8Array {
  const byteLen = Math.ceil(totalBits / 8)
  const out = new Uint8Array(byteLen)
  for (let i = 0; i < byteLen; i += 1) {
    out[i] = ~(mask[i] ?? 0) & 0xff
  }
  const remBits = totalBits & 7
  if (remBits !== 0 && byteLen > 0) {
    out[byteLen - 1] = out[byteLen - 1]! & ((1 << remBits) - 1)
  }
  return out
}

// ============================================================================
// 4. `PartialBinder` (Curried Fixed-Axis Coordinate Encoder)
// ============================================================================

export interface CoordAxisDefinition {
  readonly name: string
  readonly values: readonly string[]
}

export interface PartialBinder {
  readonly bound: Readonly<Record<string, string>>
  readonly free: readonly string[]
  readonly baseOffset: number
  readonly totalSize: number
  bind(additional: Readonly<Record<string, string>>): PartialBinder
  resolveId(remaining: Readonly<Record<string, string>>): number
}

/**
 * Creates a `PartialBinder` caching fixed-axis stride contributions (`baseOffset`) once
 * so per-request address resolution sums only the remaining free axes in O(k_free).
 */
export function createPartialBinder(
  axes: readonly CoordAxisDefinition[],
  initialFixed: Readonly<Record<string, string>> = {},
): PartialBinder {
  const index = new WeightedIndex(
    axes.map((a) => a.values.length),
    axes.map((a) => a.name),
  )
  const axisPosByName = new Map<string, number>()
  const valueIdxByAxis = new Map<string, ReadonlyMap<string, number>>()

  for (let i = 0; i < axes.length; i += 1) {
    const axis = axes[i]!
    if (!axis.name.trim() || axisPosByName.has(axis.name)) {
      throw new Error(`Invalid or duplicate axis name '${axis.name}'.`)
    }
    axisPosByName.set(axis.name, i)
    const valMap = new Map<string, number>()
    axis.values.forEach((v, idx) => valMap.set(v, idx + 1))
    valueIdxByAxis.set(axis.name, valMap)
  }

  const resolveAxisValue = (axisName: string, value: string): { readonly pos: number; readonly idx: number } => {
    const pos = axisPosByName.get(axisName)
    if (pos === undefined) {
      throw new CoordPermissionError({
        code: 'STRUCTURAL_ZERO',
        message: `Unknown coordinate axis '${axisName}'.`,
      })
    }
    const idx = valueIdxByAxis.get(axisName)?.get(value)
    if (idx === undefined) {
      throw new CoordPermissionError({
        code: 'STRUCTURAL_ZERO',
        message: `Undeclared value '${value}' on coordinate axis '${axisName}'.`,
      })
    }
    return { pos, idx }
  }

  const buildBinder = (boundMap: Readonly<Record<string, string>>, baseOffset: number): PartialBinder => {
    const free = axes.map((a) => a.name).filter((name) => !(name in boundMap))

    return {
      bound: boundMap,
      free,
      baseOffset,
      totalSize: index.size,

      bind(additional: Readonly<Record<string, string>>): PartialBinder {
        const nextBound: Record<string, string> = { ...boundMap }
        let nextOffset = baseOffset
        for (const [axisName, val] of Object.entries(additional)) {
          if (axisName in nextBound) {
            throw new Error(`Coordinate axis '${axisName}' is already bound.`)
          }
          const { pos, idx } = resolveAxisValue(axisName, val)
          nextBound[axisName] = val
          nextOffset += (idx - 1) * index.strides[pos]!
        }
        return buildBinder(nextBound, nextOffset)
      },

      resolveId(remaining: Readonly<Record<string, string>>): number {
        let addr = baseOffset
        for (const freeAxis of free) {
          const val = remaining[freeAxis]
          if (val === undefined) {
            throw new CoordPermissionError({
              code: 'STRUCTURAL_ZERO',
              message: `Missing required free coordinate axis '${freeAxis}'.`,
            })
          }
          const { pos, idx } = resolveAxisValue(freeAxis, val)
          addr += (idx - 1) * index.strides[pos]!
        }
        return addr
      },
    }
  }

  return buildBinder({}, 0).bind(initialFixed)
}

// ============================================================================
// 5. Pure WebCrypto HMAC-SHA256 `VersionedBitmap`
// ============================================================================

export interface VersionedBitmap {
  readonly prefix: string
  readonly schemaVersion: string
  /** Base64URL-encoded compact bitmask bytes. */
  readonly maskB64: string
  readonly issuedAt: string
  readonly expiresAt: string
  readonly issuer: string
  readonly signature: string
  readonly cacheEpoch?: number | undefined
}

export interface IssueVersionedBitmapArgs {
  readonly prefix: string
  readonly schemaVersion: string
  readonly mask: Uint8Array
  readonly issuer: string
  /** Relative TTL in milliseconds (optional if `expiresAtMs` is specified; clamped to `expiresAtMs` when both are set). */
  readonly ttlMs?: number | undefined
  /** Exact wall-clock expiration timestamp in epoch milliseconds (e.g., hard cutoff or `now + 1_000`). */
  readonly expiresAtMs?: number | undefined
  readonly secret: string | Uint8Array
  readonly now?: number | undefined
  readonly cacheEpoch?: number | undefined
}

export type VersionedBitmapVerifyResult =
  | { readonly ok: true; readonly mask: Uint8Array }
  | { readonly ok: false; readonly code: CoordPermissionFailureCode; readonly reason: string }

function buildBitmapSigningInput(args: {
  readonly prefix: string
  readonly schemaVersion: string
  readonly maskHex: string
  readonly issuedAt: string
  readonly expiresAt: string
  readonly issuer: string
  readonly cacheEpoch?: number | undefined
}): string {
  const parts = [
    args.prefix,
    args.schemaVersion,
    args.maskHex,
    args.issuedAt,
    args.expiresAt,
    args.issuer,
  ]
  if (args.cacheEpoch !== undefined) {
    parts.push(`epoch=${args.cacheEpoch}`)
  }
  return parts.join('|')
}

export async function issueVersionedBitmap(
  args: IssueVersionedBitmapArgs,
): Promise<VersionedBitmap> {
  const nowMs = args.now ?? Date.now()
  let resolvedExpiresAtMs: number
  if (args.expiresAtMs !== undefined) {
    if (!Number.isFinite(args.expiresAtMs) || args.expiresAtMs <= nowMs) {
      throw new Error(
        `VersionedBitmap expiresAtMs (${args.expiresAtMs}) must be strictly in the future (> nowMs ${nowMs}).`,
      )
    }
    if (args.ttlMs !== undefined) {
      if (!Number.isFinite(args.ttlMs) || args.ttlMs <= 0) {
        throw new Error(`VersionedBitmap ttlMs must be positive; got '${args.ttlMs}'.`)
      }
      resolvedExpiresAtMs = Math.min(nowMs + args.ttlMs, args.expiresAtMs)
    } else {
      resolvedExpiresAtMs = args.expiresAtMs
    }
  } else {
    if (args.ttlMs === undefined || !Number.isFinite(args.ttlMs) || args.ttlMs <= 0) {
      throw new Error(`VersionedBitmap ttlMs must be positive; got '${args.ttlMs}'.`)
    }
    resolvedExpiresAtMs = nowMs + args.ttlMs
  }
  const secretLen =
    typeof args.secret === 'string'
      ? new TextEncoder().encode(args.secret).byteLength
      : args.secret.byteLength
  if (secretLen < 16) {
    throw new Error('VersionedBitmap HMAC secret must be at least 16 bytes.')
  }

  const issuedAt = new Date(nowMs).toISOString()
  const expiresAt = new Date(resolvedExpiresAtMs).toISOString()
  const maskHex = bytesToHex(args.mask)
  const signingInput = buildBitmapSigningInput({
    prefix: args.prefix,
    schemaVersion: args.schemaVersion,
    maskHex,
    issuedAt,
    expiresAt,
    issuer: args.issuer,
    cacheEpoch: args.cacheEpoch,
  })
  const signature = await webCryptoHmacSha256Hex(args.secret, signingInput)

  return {
    prefix: args.prefix,
    schemaVersion: args.schemaVersion,
    maskB64: encodeBase64Url(args.mask),
    issuedAt,
    expiresAt,
    issuer: args.issuer,
    signature,
    ...(args.cacheEpoch !== undefined ? { cacheEpoch: args.cacheEpoch } : {}),
  }
}

export async function verifyVersionedBitmap(args: {
  readonly bitmap: VersionedBitmap
  readonly secret: string | Uint8Array
  readonly previousSecrets?: readonly (string | Uint8Array)[] | undefined
  readonly expectedPrefix?: string | undefined
  readonly expectedSchemaVersion?: string | undefined
  readonly minCacheEpoch?: number | undefined
  readonly now?: number | undefined
}): Promise<VersionedBitmapVerifyResult> {
  const { bitmap } = args
  if (
    !bitmap ||
    !bitmap.prefix ||
    !bitmap.schemaVersion ||
    !bitmap.maskB64 ||
    !bitmap.issuedAt ||
    !bitmap.expiresAt ||
    !bitmap.signature
  ) {
    return {
      ok: false,
      code: 'BITMAP_INVALID_FORMAT',
      reason: 'VersionedBitmap is missing required fields.',
    }
  }

  const mask = decodeBase64Url(bitmap.maskB64)
  if (!mask) {
    return {
      ok: false,
      code: 'BITMAP_INVALID_FORMAT',
      reason: 'VersionedBitmap has invalid canonical base64url mask encoding.',
    }
  }

  const expiresAtMs = Date.parse(bitmap.expiresAt)
  if (!Number.isFinite(expiresAtMs)) {
    return {
      ok: false,
      code: 'BITMAP_INVALID_FORMAT',
      reason: 'VersionedBitmap expiresAt is not a valid ISO timestamp.',
    }
  }
  const nowMs = args.now ?? Date.now()
  if (nowMs >= expiresAtMs) {
    return {
      ok: false,
      code: 'BITMAP_EXPIRED',
      reason: `VersionedBitmap expired at ${bitmap.expiresAt}.`,
    }
  }

  if (args.expectedPrefix && bitmap.prefix !== args.expectedPrefix) {
    return {
      ok: false,
      code: 'SHARD_SCOPE_MISMATCH',
      reason: `Expected shard prefix '${args.expectedPrefix}', got '${bitmap.prefix}'.`,
    }
  }

  if (args.expectedSchemaVersion && bitmap.schemaVersion !== args.expectedSchemaVersion) {
    return {
      ok: false,
      code: 'SCHEMA_VERSION_MISMATCH',
      reason: `Expected bitmap schemaVersion '${args.expectedSchemaVersion}', got '${bitmap.schemaVersion}'.`,
    }
  }

  if (
    args.minCacheEpoch !== undefined &&
    (bitmap.cacheEpoch === undefined || bitmap.cacheEpoch < args.minCacheEpoch)
  ) {
    return {
      ok: false,
      code: 'BITMAP_EXPIRED',
      reason: `VersionedBitmap cacheEpoch (${bitmap.cacheEpoch ?? 'none'}) is stale (< ${args.minCacheEpoch}).`,
    }
  }

  const signingInput = buildBitmapSigningInput({
    prefix: bitmap.prefix,
    schemaVersion: bitmap.schemaVersion,
    maskHex: bytesToHex(mask),
    issuedAt: bitmap.issuedAt,
    expiresAt: bitmap.expiresAt,
    issuer: bitmap.issuer,
    cacheEpoch: bitmap.cacheEpoch,
  })

  const candidates = [args.secret, ...(args.previousSecrets ?? [])]
  for (const candidate of candidates) {
    const expectedSig = await webCryptoHmacSha256Hex(candidate, signingInput)
    if (constantTimeEqualStrings(expectedSig, bitmap.signature)) {
      return { ok: true, mask }
    }
  }

  return {
    ok: false,
    code: 'BITMAP_SIGNATURE_MISMATCH',
    reason: 'VersionedBitmap HMAC-SHA256 signature verification failed.',
  }
}

// ============================================================================
// 6. `ScopedDisjointPermissionIndex` (Shard Isolation + Structural Zero)
// ============================================================================

export interface ResourceActionSlice {
  readonly resourceType: string
  readonly actions: readonly string[]
}

export interface ScopedDisjointSchemaSpec {
  readonly serviceId: string
  readonly defaultOrg?: string | undefined
  readonly surfaces?: readonly string[] | undefined
  readonly resources: readonly ResourceActionSlice[]
  readonly schemaVersion?: string | undefined
}

export interface ScopedDisjointGrant {
  readonly surface: string
  readonly resourceType: string
  readonly action: string
}

/**
 * Orthogonal shard-scoped `DisjointUnionIndex` permission encoder:
 *   - Removes `(org, service)` from Cartesian multiplication into `shard:<serviceId>[::<org>]`
 *     prefixes, defeating cross-tenant/cross-service bitmap replay (`SHARD_SCOPE_MISMATCH`).
 *   - Indexes ONLY declared `[surface × actions]` slices per `resourceType`, rejecting
 *     undeclared combinations fail-closed as `STRUCTURAL_ZERO`.
 */
export class ScopedDisjointPermissionIndex {
  readonly serviceId: string
  readonly defaultOrg: string
  readonly schemaVersion: string
  readonly surfaces: readonly string[]
  readonly resourceActions: ReadonlyMap<string, readonly string[]>
  readonly union: DisjointUnionIndex
  readonly validOperationsCount: number
  readonly cartesianSlotsIfDense: number

  private readonly surfaceIndex: ReadonlyMap<string, number>
  private readonly actionIndexByResource: ReadonlyMap<string, ReadonlyMap<string, number>>

  constructor(spec: ScopedDisjointSchemaSpec) {
    if (!spec.serviceId.trim()) {
      throw new Error('ScopedDisjointPermissionIndex requires a non-empty serviceId.')
    }
    const surfaces = spec.surfaces
      ? [...new Set(spec.surfaces.map((s) => s.trim()).filter(Boolean))]
      : ['filesystem', 'mcp', 'cli', 'acp', 'vault', 'studio', 'gateway']
    if (surfaces.length === 0) {
      throw new Error('ScopedDisjointPermissionIndex requires at least one surface.')
    }
    if (!spec.resources || spec.resources.length === 0) {
      throw new Error('ScopedDisjointPermissionIndex requires at least one resource slice.')
    }

    this.serviceId = spec.serviceId.trim()
    this.defaultOrg = spec.defaultOrg?.trim() || 'main'
    this.schemaVersion = spec.schemaVersion?.trim() || 'sdv1'
    this.surfaces = surfaces

    const sMap = new Map<string, number>()
    surfaces.forEach((s, i) => sMap.set(s, i + 1))
    this.surfaceIndex = sMap

    const resActions = new Map<string, readonly string[]>()
    const actIdxMap = new Map<string, ReadonlyMap<string, number>>()
    const variants: DisjointUnionVariant[] = []
    const globalActions = new Set<string>()
    let opCount = 0

    for (const slice of spec.resources) {
      const resourceType = slice.resourceType.trim()
      if (!resourceType || resActions.has(resourceType)) {
        throw new Error(`Invalid or duplicate resourceType slice '${slice.resourceType}'.`)
      }
      const uniqueActions = [...new Set(slice.actions.map((a) => a.trim()).filter(Boolean))]
      if (uniqueActions.length === 0) {
        throw new Error(`Resource slice '${resourceType}' must declare at least one action.`)
      }
      resActions.set(resourceType, uniqueActions)
      const aMap = new Map<string, number>()
      uniqueActions.forEach((act, i) => {
        aMap.set(act, i + 1)
        globalActions.add(act)
      })
      actIdxMap.set(resourceType, aMap)
      variants.push({
        kind: resourceType,
        shape: [surfaces.length, uniqueActions.length],
        labels: ['surface', 'action'],
      })
      opCount += uniqueActions.length
    }

    this.resourceActions = resActions
    this.actionIndexByResource = actIdxMap
    this.union = new DisjointUnionIndex(variants)
    this.validOperationsCount = opCount
    this.cartesianSlotsIfDense =
      surfaces.length * spec.resources.length * Math.max(1, globalActions.size)
  }

  get slotsPerShard(): number {
    return this.union.totalSize
  }

  get densityRatio(): number {
    return Number((this.slotsPerShard / Math.max(1, this.cartesianSlotsIfDense)).toFixed(4))
  }

  shardKey(org?: string): string {
    const cleanOrg = org?.trim()
    if (!cleanOrg || cleanOrg === this.defaultOrg) return this.serviceId
    return `${this.serviceId}::${cleanOrg}`
  }

  shardPrefix(org?: string): string {
    return `shard:${this.shardKey(org)}`
  }

  hasOperation(surface: string, resourceType: string, action: string): boolean {
    if (!this.surfaceIndex.has(surface)) return false
    return this.actionIndexByResource.get(resourceType)?.has(action) === true
  }

  resolveAddress(surface: string, resourceType: string, action: string): number {
    const sIdx = this.surfaceIndex.get(surface)
    if (sIdx === undefined) {
      throw new CoordPermissionError({
        code: 'STRUCTURAL_ZERO',
        message: `Unsupported surface '${surface}' in shard index '${this.serviceId}'.`,
      })
    }
    const actMap = this.actionIndexByResource.get(resourceType)
    if (!actMap) {
      throw new CoordPermissionError({
        code: 'STRUCTURAL_ZERO',
        message: `Structural-zero resourceType '${resourceType}' in service '${this.serviceId}'.`,
      })
    }
    const aIdx = actMap.get(action)
    if (aIdx === undefined) {
      throw new CoordPermissionError({
        code: 'STRUCTURAL_ZERO',
        message: `Structural-zero operation '${resourceType}.${action}' is not declared for service '${this.serviceId}'.`,
      })
    }
    return this.union.encode(resourceType, [sIdx, aIdx])
  }

  async issueShardBitmap(args: {
    readonly org?: string | undefined
    readonly grants: readonly ScopedDisjointGrant[]
    readonly secret: string | Uint8Array
    readonly ttlMs?: number | undefined
    readonly now?: number | undefined
    readonly cacheEpoch?: number | undefined
  }): Promise<VersionedBitmap> {
    const addresses = args.grants.map((g) =>
      this.resolveAddress(g.surface, g.resourceType, g.action),
    )
    const mask = buildBitMask(this.slotsPerShard, addresses)
    return issueVersionedBitmap({
      prefix: this.shardPrefix(args.org),
      schemaVersion: this.schemaVersion,
      mask,
      issuer: `oa-coord-bitmap:${this.serviceId}`,
      ttlMs: args.ttlMs ?? 5 * 60 * 1000,
      secret: args.secret,
      now: args.now,
      cacheEpoch: args.cacheEpoch,
    })
  }

  async checkShardBitmap(args: {
    readonly org?: string | undefined
    readonly bitmap: VersionedBitmap
    readonly query: ScopedDisjointGrant
    readonly secret: string | Uint8Array
    readonly previousSecrets?: readonly (string | Uint8Array)[] | undefined
    readonly minCacheEpoch?: number | undefined
    readonly now?: number | undefined
  }): Promise<{ readonly allowed: boolean; readonly code?: CoordPermissionFailureCode | undefined; readonly reason?: string | undefined }> {
    const verified = await verifyVersionedBitmap({
      bitmap: args.bitmap,
      secret: args.secret,
      previousSecrets: args.previousSecrets,
      expectedPrefix: this.shardPrefix(args.org),
      expectedSchemaVersion: this.schemaVersion,
      minCacheEpoch: args.minCacheEpoch,
      now: args.now,
    })
    if (!verified.ok) {
      return { allowed: false, code: verified.code, reason: verified.reason }
    }
    if (!this.hasOperation(args.query.surface, args.query.resourceType, args.query.action)) {
      return {
        allowed: false,
        code: 'STRUCTURAL_ZERO',
        reason: `Operation '${args.query.surface}:${args.query.resourceType}.${args.query.action}' is a structural zero.`,
      }
    }
    const addr = this.resolveAddress(
      args.query.surface,
      args.query.resourceType,
      args.query.action,
    )
    if (!hasBit(verified.mask, addr)) {
      return {
        allowed: false,
        code: 'BITMAP_PERMISSION_DENIED',
        reason: `Bitmap denies '${args.query.surface}:${args.query.resourceType}.${args.query.action}'.`,
      }
    }
    return { allowed: true }
  }
}

// ============================================================================
// 7. Pass-1 O(1) Coordinate Bitmap AOP Aspect (`AOP_ORDER.PASS1_MATRIX = 22`)
// ============================================================================

export interface CreateCoordBitmapAspectOptions<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly index: ScopedDisjointPermissionIndex
  readonly secret: string | Uint8Array
  readonly previousSecrets?: readonly (string | Uint8Array)[] | undefined
  readonly getMinCacheEpoch?: (() => number) | undefined
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
  readonly skip?: ((jp: AopJoinPoint<TInput, TMeta>) => boolean) | undefined
  /** Resolves the caller's `VersionedBitmap` (e.g., from header, token claim, or in-memory cache). */
  readonly resolveBitmap: (
    jp: AopJoinPoint<TInput, TMeta>,
  ) => Promise<VersionedBitmap | null | undefined> | VersionedBitmap | null | undefined
  /** Extracts the `(surface, resourceType, action, org?)` coordinates for this request. */
  readonly resolveQuery: (
    jp: AopJoinPoint<TInput, TMeta>,
  ) => (ScopedDisjointGrant & { readonly org?: string | undefined }) | null | undefined
  readonly onDenied?: ((
    jp: AopJoinPoint<TInput, TMeta>,
    error: CoordPermissionError,
  ) => Promise<TResult> | TResult) | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Pass-1 O(1) Coordinate-Bitmap Permission Aspect (`AOP_ORDER.PASS1_MATRIX = 22`).
 * Evaluates shard-scoped `VersionedBitmap` permissions with ZERO external ReBAC calls
 * and rejects undeclared combinations (Structural Zero) fail-closed.
 */
export function createCoordBitmapAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateCoordBitmapAspectOptions<TInput, TResult, TMeta>,
): AopAspect<TInput, TResult, TMeta> {
  return {
    id: options.id ?? 'pass1:coord-bitmap',
    description: `Pass 1 O(1) ScopedDisjointPermissionIndex bitmap guard (${options.index.serviceId})`,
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

      const bitmap = await options.resolveBitmap(jp)
      if (!bitmap) {
        jp.attributes[AUTHZ_ATTR_PASS_LAYER] = 'pass1_bitmap'
        jp.attributes[AUTHZ_ATTR_REBAC_CALLED] = false
        jp.attributes[AUTHZ_ATTR_DENY_REASON] = 'BITMAP_MISSING'
        const err = new CoordPermissionError({
          code: 'BITMAP_MISSING',
          message: `Missing VersionedBitmap credential for '${query.resourceType}.${query.action}'.`,
          httpStatus: 403,
        })
        if (options.onDenied) return await options.onDenied(jp, err)
        throw err
      }

      const res = await options.index.checkShardBitmap({
        org: query.org ?? jp.tenant,
        bitmap,
        query,
        secret: options.secret,
        previousSecrets: options.previousSecrets,
        minCacheEpoch: options.getMinCacheEpoch?.(),
        now: options.now?.(),
      })

      jp.attributes[AUTHZ_ATTR_PASS_LAYER] = 'pass1_bitmap'
      if (jp.attributes[AUTHZ_ATTR_REBAC_CALLED] === undefined) {
        jp.attributes[AUTHZ_ATTR_REBAC_CALLED] = false
      }

      if (!res.allowed) {
        const code = res.code ?? 'BITMAP_PERMISSION_DENIED'
        jp.attributes[AUTHZ_ATTR_DENY_REASON] = code
        const err = new CoordPermissionError({
          code,
          message: res.reason ?? 'Denied by Pass-1 coordinate bitmap policy.',
        })
        if (options.onDenied) return await options.onDenied(jp, err)
        throw err
      }

      return proceed()
    },
  }
}

// ============================================================================
// 8. Multi-Tier Layered Bitmap Management (Cold / Warm / Hot / Ephemeral Tiers)
// ============================================================================

/**
 * Update-cadence classification separating stable vs rapidly changing permission bitmaps:
 *   - `'cold'`      : hours ~ days (role/org/plan baseline)
 *   - `'warm'`      : minutes (temporary project overlay, session ceiling)
 *   - `'hot'`       : tens of seconds (kill-switch / revocation deny feed)
 *   - `'ephemeral'` : sub-second ~ seconds (e.g. 1s heartbeat lease or exact wall-clock deadline)
 */
export type BitmapVolatility = 'cold' | 'warm' | 'hot' | 'ephemeral'

/**
 * Boolean composition semantics for a bitmap tier:
 *   - `'allow'`   : additive grants combined via bitwise OR (`baseline | overlay`)
 *   - `'ceiling'` : monotonic upper bound combined via bitwise AND (`allow & ceiling`)
 *   - `'deny'`    : highest-precedence subtractive revocation via bitwise AND-NOT (`& ~deny`)
 *
 * Effective mask formula:
 *   `effective = ((OR allow_tiers) & (AND ceiling_tiers)) & ~(OR deny_tiers)`
 */
export type BitmapLayerEffect = 'allow' | 'ceiling' | 'deny'

export interface BitmapTierSpec {
  /** Unique tier identifier embedded in the signed prefix (`#tier=<id>`). */
  readonly id: string
  /** Expected update frequency (`cold` hours-days, `warm` minutes, `hot` seconds, `ephemeral` <= few seconds). */
  readonly volatility: BitmapVolatility
  /** Bitwise algebra role (`allow` | `ceiling` | `deny`). */
  readonly effect: BitmapLayerEffect
  /** Default issuance TTL in milliseconds for this tier (supports ultra-short leases such as `1_000`). */
  readonly ttlMs: number
  /** Proactive refresh lead window before expiry (default: `min(ttlMs * 0.2, 60_000)`). */
  readonly refreshAheadMs?: number | undefined
  /**
   * Optional bounded stale-while-revalidate grace window in ms when a refresh source temporarily fails
   * (default `0` = strict Fail-Closed; NEVER applies to `stale_epoch`, `invalid`, or `missing`).
   */
  readonly graceWindowMs?: number | undefined
  /** If `true`, missing or expired bitmap for this tier fails closed. */
  readonly required?: boolean | undefined
  /** HTTP status emitted when a `required` tier is missing (`401` for allow/ceiling, `503` for hot deny). */
  readonly missingHttpStatus?: 401 | 403 | 503 | undefined
  /** Optional tier-specific HMAC secret (defaults to manager `defaultSecret`). */
  readonly secret?: string | Uint8Array | undefined
  /** Optional previous secrets for zero-downtime per-tier key rotation. */
  readonly previousSecrets?: readonly (string | Uint8Array)[] | undefined
  readonly description?: string | undefined
}

export interface CreateStandardBitmapTiersOptions {
  readonly baselineTtlMs?: number | undefined
  readonly overlayTtlMs?: number | undefined
  readonly ceilingTtlMs?: number | undefined
  readonly revocationTtlMs?: number | undefined
  /** When `true`, requests fail closed (`503`) if the hot `revocation` bitmap is missing or expired. */
  readonly revocationRequired?: boolean | undefined
  /** When `true` (or when `ephemeralTtlMs` is provided), appends an ultra-short `lease` tier (default `1_000`ms). */
  readonly ephemeralLease?: boolean | undefined
  readonly ephemeralTtlMs?: number | undefined
  readonly ephemeralEffect?: BitmapLayerEffect | undefined
  readonly ephemeralRequired?: boolean | undefined
  readonly ephemeralSecret?: string | Uint8Array | undefined
  readonly baselineSecret?: string | Uint8Array | undefined
  readonly overlaySecret?: string | Uint8Array | undefined
  readonly ceilingSecret?: string | Uint8Array | undefined
  readonly revocationSecret?: string | Uint8Array | undefined
}

/**
 * Standard multi-tier volatility blueprint separating rarely updated baseline grants from
 * frequently updated overlays, session ceilings, hot revocations, and optional 1-second ephemeral leases:
 *   - `baseline`   (cold,      6h TTL,  allow,   required)   — org/plan/role structural grants
 *   - `overlay`    (warm,      5m TTL,  allow,   optional)   — temporary project/JIT grants
 *   - `ceiling`    (warm,      5m TTL,  ceiling, optional)   — session/agent monotonic narrowing cap
 *   - `revocation` (hot,       30s TTL, deny,    opt/req)    — instant per-subject kill-switch / deny mask
 *   - `lease`      (ephemeral, 1s TTL,  ceiling, opt/req)    — optional real-time 1s / deadline capability lease
 */
export function createStandardBitmapTiers(
  options?: CreateStandardBitmapTiersOptions,
): readonly BitmapTierSpec[] {
  const tiers: BitmapTierSpec[] = [
    {
      id: 'baseline',
      volatility: 'cold',
      effect: 'allow',
      ttlMs: options?.baselineTtlMs ?? 6 * 60 * 60 * 1000,
      required: true,
      missingHttpStatus: 401,
      ...(options?.baselineSecret !== undefined ? { secret: options.baselineSecret } : {}),
      description: 'Cold structural role/plan baseline allow bitmap (long TTL, rare updates)',
    },
    {
      id: 'overlay',
      volatility: 'warm',
      effect: 'allow',
      ttlMs: options?.overlayTtlMs ?? 5 * 60 * 1000,
      required: false,
      ...(options?.overlaySecret !== undefined ? { secret: options.overlaySecret } : {}),
      description: 'Warm additive overlay allow bitmap for temporary project/JIT grants',
    },
    {
      id: 'ceiling',
      volatility: 'warm',
      effect: 'ceiling',
      ttlMs: options?.ceilingTtlMs ?? 5 * 60 * 1000,
      required: false,
      ...(options?.ceilingSecret !== undefined ? { secret: options.ceilingSecret } : {}),
      description: 'Warm monotonic upper-bound ceiling bitmap for session/agent attenuation',
    },
    {
      id: 'revocation',
      volatility: 'hot',
      effect: 'deny',
      ttlMs: options?.revocationTtlMs ?? 30 * 1000,
      required: options?.revocationRequired ?? false,
      missingHttpStatus: 503,
      ...(options?.revocationSecret !== undefined ? { secret: options.revocationSecret } : {}),
      description: 'Hot subtractive deny/kill-switch bitmap (short TTL, instant epoch bump)',
    },
  ]

  if (options?.ephemeralLease || options?.ephemeralTtlMs !== undefined) {
    const ephTtl = options.ephemeralTtlMs ?? 1_000
    tiers.push({
      id: 'lease',
      volatility: 'ephemeral',
      effect: options.ephemeralEffect ?? 'ceiling',
      ttlMs: ephTtl,
      refreshAheadMs: Math.min(Math.max(50, Math.floor(ephTtl * 0.25)), Math.floor(ephTtl * 0.5)),
      graceWindowMs: 0,
      required: options.ephemeralRequired ?? true,
      missingHttpStatus: 401,
      ...(options.ephemeralSecret !== undefined ? { secret: options.ephemeralSecret } : {}),
      description: 'Ephemeral ultra-short lease / exact-deadline bitmap (e.g. 1s TTL, strict fail-closed)',
    })
  }

  return tiers
}

/**
 * Computes a domain-separated signed shard prefix for a specific bitmap tier:
 *   `${baseShardPrefix}#tier=${tierId}`
 * Prevents cross-tier substitution attacks (e.g., replaying an `overlay` bitmap as `baseline`
 * or `revocation`), even when tiers share a default HMAC secret.
 */
export function tieredShardPrefix(baseShardPrefix: string, tierId: string): string {
  const cleanTier = tierId.trim()
  if (!cleanTier || cleanTier.includes('|') || cleanTier.includes('#')) {
    throw new Error(`Invalid bitmap tierId '${tierId}'. Must be non-empty and exclude '|' and '#'.`)
  }
  return `${baseShardPrefix}#tier=${cleanTier}`
}

export interface LayeredBitmapBundle {
  readonly subjectId?: string | undefined
  readonly org?: string | undefined
  readonly layers: Readonly<Record<string, VersionedBitmap | undefined>>
}

export type BitmapTierRefreshState =
  | 'fresh'
  | 'expiring_soon'
  | 'expired'
  | 'stale_epoch'
  | 'missing'
  | 'invalid'

export interface BitmapTierStatus {
  readonly tierId: string
  readonly volatility: BitmapVolatility
  readonly effect: BitmapLayerEffect
  readonly state: BitmapTierRefreshState
  readonly required: boolean
  readonly cacheEpoch?: number | undefined
  readonly minCacheEpoch: number
  readonly expiresAt?: string | undefined
  readonly remainingMs?: number | undefined
  readonly reason?: string | undefined
}

export interface LayeredBitmapRefreshPlan {
  /** `true` iff no required tier is missing/expired/stale/invalid and no present optional tier is expired/stale/invalid. */
  readonly healthy: boolean
  /** `true` iff at least one tier needs immediate or proactive refresh. */
  readonly needsRefresh: boolean
  /** Exact subset of tier IDs that should be re-fetched/re-issued (fresh Cold tiers are omitted). */
  readonly tiersToRefresh: readonly string[]
  readonly statuses: readonly BitmapTierStatus[]
}

export type LayeredBitmapComposeResult =
  | {
      readonly ok: true
      readonly effectiveMask: Uint8Array
      readonly allowMask: Uint8Array
      readonly ceilingMask?: Uint8Array | undefined
      readonly denyMask: Uint8Array
      readonly activeTiers: readonly string[]
      readonly fingerprint: string
      readonly fromCache: boolean
    }
  | {
      readonly ok: false
      readonly code: CoordPermissionFailureCode
      readonly tierId?: string | undefined
      readonly httpStatus: 401 | 403 | 503
      readonly reason: string
    }

export type LayeredPermissionCheckResult =
  | {
      readonly allowed: true
      readonly activeTiers: readonly string[]
      readonly fromCache: boolean
    }
  | {
      readonly allowed: false
      readonly code: CoordPermissionFailureCode
      readonly tierId?: string | undefined
      readonly httpStatus: 401 | 403 | 503
      readonly reason: string
    }

export interface LayeredBitmapManagerOptions {
  readonly index: ScopedDisjointPermissionIndex
  readonly tiers: readonly BitmapTierSpec[]
  readonly defaultSecret: string | Uint8Array
  readonly defaultPreviousSecrets?: readonly (string | Uint8Array)[] | undefined
  readonly issuer?: string | undefined
  /** Bounded in-memory cache of verified composed masks keyed by tier signatures & epochs (default `512`). */
  readonly maxCacheEntries?: number | undefined
  readonly now?: (() => number) | undefined
}

export interface BitmapTierFetchContext {
  readonly tierId: string
  readonly tier: BitmapTierSpec
  readonly reason: BitmapTierRefreshState
  readonly bundle: LayeredBitmapBundle
  readonly org?: string | undefined
  readonly minCacheEpoch: number
  readonly nowMs: number
}

export type BitmapTierFetcher = (
  ctx: BitmapTierFetchContext,
) => Promise<VersionedBitmap | undefined> | VersionedBitmap | undefined

export interface ResolveBundleWithRefreshOptions {
  readonly org?: string | undefined
  readonly now?: number | undefined
  /**
   * When `true`, also awaits proactive refreshes for `'expiring_soon'` tiers instead of
   * dispatching them non-blocking in the background (useful in worker prefetch loops).
   */
  readonly awaitProactiveRefresh?: boolean | undefined
  /** Invoked whenever one or more tiers are refreshed (both blocking and proactive background). */
  readonly onBundleUpdated?: ((
    nextBundle: LayeredBitmapBundle,
    refreshedTiers: readonly string[],
  ) => void | Promise<void>) | undefined
  /** Optional sink for non-blocking background proactive refresh failures. */
  readonly onBackgroundRefreshError?: ((tierId: string, error: unknown) => void) | undefined
}

export interface ResolveBundleWithRefreshResult {
  readonly bundle: LayeredBitmapBundle
  /** Tier IDs synchronously refreshed before returning (never includes fresh Cold tiers). */
  readonly refreshedTiers: readonly string[]
  /** Tier IDs whose proactive background refresh was started or coalesced (`expiring_soon`). */
  readonly backgroundRefreshesStarted: readonly string[]
  /** Tier IDs that failed refresh and fell back to an explicitly configured `graceWindowMs`. */
  readonly graceFallbackTiers: readonly string[]
  readonly planBefore: LayeredBitmapRefreshPlan
}

interface CachedLayeredComposition {
  readonly effectiveMask: Uint8Array
  readonly allowMask: Uint8Array
  readonly ceilingMask?: Uint8Array | undefined
  readonly denyMask: Uint8Array
  readonly activeTiers: readonly string[]
  readonly minExpiresAtMs: number
}

/**
 * Pure Web-Standard Multi-Tier Layered Bitmap Manager.
 *
 * Separates Cold (hours-days), Warm (minutes), Hot (tens of seconds), and Ephemeral
 * (sub-second ~ seconds, e.g. 1s TTL or exact wall-clock `expiresAtMs` deadline) permission
 * bitmaps with independent TTLs, independent `cacheEpoch` counters, independent signing key
 * rotation, cross-tier substitution protection (`#tier=<id>`), single-flight selective
 * auto-refresh (`resolveBundleWithRefresh`), bounded O(1) verified-composition memoization,
 * and bitwise effective mask resolution:
 *
 *   `effective = ((OR allow) & (AND ceiling)) & ~(OR deny)`
 */
export class LayeredBitmapManager {
  readonly index: ScopedDisjointPermissionIndex
  readonly tiers: readonly BitmapTierSpec[]
  private readonly tierMap = new Map<string, BitmapTierSpec>()
  private readonly tierEpochs = new Map<string, number>()
  private readonly defaultSecret: string | Uint8Array
  private readonly defaultPreviousSecrets: readonly (string | Uint8Array)[]
  private readonly issuer: string
  private readonly maxCacheEntries: number
  private readonly nowFn: () => number
  private readonly cache = new Map<string, CachedLayeredComposition>()
  private readonly inFlightRefreshes = new Map<string, Promise<VersionedBitmap | undefined>>()

  constructor(options: LayeredBitmapManagerOptions) {
    if (options.tiers.length === 0) {
      throw new Error('LayeredBitmapManager requires at least one BitmapTierSpec.')
    }
    this.index = options.index
    this.defaultSecret = options.defaultSecret
    this.defaultPreviousSecrets = options.defaultPreviousSecrets ?? []
    this.issuer = options.issuer ?? `oa-layered-bitmap:${options.index.serviceId}`
    this.maxCacheEntries = Math.max(0, Math.floor(options.maxCacheEntries ?? 512))
    this.nowFn = options.now ?? (() => Date.now())

    const validatedTiers: BitmapTierSpec[] = []
    for (const tier of options.tiers) {
      const id = tier.id.trim()
      if (!id || id.includes('|') || id.includes('#')) {
        throw new Error(`Invalid tier id '${tier.id}'.`)
      }
      if (this.tierMap.has(id)) {
        throw new Error(`Duplicate bitmap tier id '${id}'.`)
      }
      if (!Number.isFinite(tier.ttlMs) || tier.ttlMs <= 0) {
        throw new Error(`Bitmap tier '${id}' ttlMs must be positive; got '${tier.ttlMs}'.`)
      }
      const normalized: BitmapTierSpec = { ...tier, id }
      this.tierMap.set(id, normalized)
      this.tierEpochs.set(id, 1)
      validatedTiers.push(normalized)
    }
    this.tiers = validatedTiers
  }

  getTier(tierId: string): BitmapTierSpec {
    const tier = this.tierMap.get(tierId)
    if (!tier) {
      throw new Error(`Unknown bitmap tier '${tierId}'.`)
    }
    return tier
  }

  getTierEpoch(tierId: string): number {
    this.getTier(tierId)
    return this.tierEpochs.get(tierId) ?? 1
  }

  /**
   * Increments ONLY the specified tier's minimum `cacheEpoch` so hot/warm updates
   * never invalidate cold baseline bitmaps.
   */
  bumpTierEpoch(tierId: string): number {
    const next = this.getTierEpoch(tierId) + 1
    this.tierEpochs.set(tierId, next)
    this.cache.clear()
    return next
  }

  setTierEpoch(tierId: string, epoch: number): void {
    this.getTier(tierId)
    if (!Number.isInteger(epoch) || epoch < 1) {
      throw new Error(`Tier '${tierId}' cacheEpoch must be a positive integer; got '${epoch}'.`)
    }
    this.tierEpochs.set(tierId, epoch)
    this.cache.clear()
  }

  getAllTierEpochs(): Readonly<Record<string, number>> {
    const out: Record<string, number> = {}
    for (const tier of this.tiers) {
      out[tier.id] = this.tierEpochs.get(tier.id) ?? 1
    }
    return out
  }

  clearCache(): void {
    this.cache.clear()
  }

  get cacheSize(): number {
    return this.cache.size
  }

  /**
   * Issues and signs ONLY a single tier's `VersionedBitmap` using that tier's independent
   * TTL (or exact wall-clock `expiresAtMs` deadline), `cacheEpoch`, signing secret, and
   * domain-separated prefix (`#tier=<id>`).
   */
  async issueTierBitmap(args: {
    readonly tierId: string
    readonly org?: string | undefined
    readonly grants?: readonly ScopedDisjointGrant[] | undefined
    readonly mask?: Uint8Array | undefined
    readonly issuer?: string | undefined
    readonly ttlMs?: number | undefined
    /** Exact wall-clock expiration timestamp in ms (e.g. hard cutoff or `now + 1_000`). */
    readonly expiresAtMs?: number | undefined
    readonly cacheEpoch?: number | undefined
    readonly now?: number | undefined
  }): Promise<VersionedBitmap> {
    const tier = this.getTier(args.tierId)
    const expectedBytes = Math.ceil(this.index.slotsPerShard / 8)
    let mask: Uint8Array
    if (args.mask !== undefined) {
      if (args.mask.byteLength !== expectedBytes) {
        throw new Error(
          `Tier '${tier.id}' mask byte length (${args.mask.byteLength}) must equal ${expectedBytes}.`,
        )
      }
      mask = args.mask
    } else {
      const grants = args.grants ?? []
      const addresses = grants.map((g) =>
        this.index.resolveAddress(g.surface, g.resourceType, g.action),
      )
      mask = buildBitMask(this.index.slotsPerShard, addresses)
    }

    const prefix = tieredShardPrefix(this.index.shardPrefix(args.org), tier.id)
    const secret = tier.secret ?? this.defaultSecret
    const epoch = args.cacheEpoch ?? this.getTierEpoch(tier.id)

    return issueVersionedBitmap({
      prefix,
      schemaVersion: this.index.schemaVersion,
      mask,
      issuer: args.issuer ?? `${this.issuer}:${tier.id}`,
      ...(args.expiresAtMs !== undefined
        ? {
            expiresAtMs: args.expiresAtMs,
            ...(args.ttlMs !== undefined ? { ttlMs: args.ttlMs } : {}),
          }
        : { ttlMs: args.ttlMs ?? tier.ttlMs }),
      secret,
      now: args.now ?? this.nowFn(),
      cacheEpoch: epoch,
    })
  }

  /** Immutably replaces or clears a single tier bitmap inside an existing bundle. */
  patchBundleLayer(
    bundle: LayeredBitmapBundle,
    tierId: string,
    bitmap: VersionedBitmap | undefined,
  ): LayeredBitmapBundle {
    this.getTier(tierId)
    const nextLayers: Record<string, VersionedBitmap | undefined> = { ...bundle.layers }
    if (bitmap === undefined) {
      delete nextLayers[tierId]
    } else {
      nextLayers[tierId] = bitmap
    }
    return {
      ...(bundle.subjectId !== undefined ? { subjectId: bundle.subjectId } : {}),
      ...(bundle.org !== undefined ? { org: bundle.org } : {}),
      layers: nextLayers,
    }
  }

  /**
   * Synchronously inspects each tier's freshness (0 WebCrypto calls) and returns the exact
   * subset of tiers needing proactive or immediate refresh while leaving fresh Cold tiers untouched.
   */
  planRefresh(bundle: LayeredBitmapBundle, nowMs?: number): LayeredBitmapRefreshPlan {
    const now = nowMs ?? this.nowFn()
    const statuses: BitmapTierStatus[] = []
    const tiersToRefresh: string[] = []
    let healthy = true

    for (const tier of this.tiers) {
      const required = tier.required === true
      const minCacheEpoch = this.getTierEpoch(tier.id)
      const bitmap = bundle.layers[tier.id]
      const refreshAheadMs =
        tier.refreshAheadMs ?? Math.min(Math.floor(tier.ttlMs * 0.2), 60_000)

      if (!bitmap) {
        if (required) {
          healthy = false
          tiersToRefresh.push(tier.id)
        }
        statuses.push({
          tierId: tier.id,
          volatility: tier.volatility,
          effect: tier.effect,
          state: 'missing',
          required,
          minCacheEpoch,
          reason: required ? `Required tier '${tier.id}' is missing.` : 'Optional tier not present.',
        })
        continue
      }

      const expiresAtMs = Date.parse(bitmap.expiresAt)
      if (!Number.isFinite(expiresAtMs) || bitmap.schemaVersion !== this.index.schemaVersion) {
        healthy = false
        tiersToRefresh.push(tier.id)
        statuses.push({
          tierId: tier.id,
          volatility: tier.volatility,
          effect: tier.effect,
          state: 'invalid',
          required,
          ...(bitmap.cacheEpoch !== undefined ? { cacheEpoch: bitmap.cacheEpoch } : {}),
          minCacheEpoch,
          expiresAt: bitmap.expiresAt,
          reason:
            bitmap.schemaVersion !== this.index.schemaVersion
              ? `Schema version '${bitmap.schemaVersion}' != '${this.index.schemaVersion}'.`
              : `Invalid expiresAt '${bitmap.expiresAt}'.`,
        })
        continue
      }

      if (bitmap.cacheEpoch === undefined || bitmap.cacheEpoch < minCacheEpoch) {
        healthy = false
        tiersToRefresh.push(tier.id)
        statuses.push({
          tierId: tier.id,
          volatility: tier.volatility,
          effect: tier.effect,
          state: 'stale_epoch',
          required,
          ...(bitmap.cacheEpoch !== undefined ? { cacheEpoch: bitmap.cacheEpoch } : {}),
          minCacheEpoch,
          expiresAt: bitmap.expiresAt,
          remainingMs: Math.max(0, expiresAtMs - now),
          reason: `Tier '${tier.id}' cacheEpoch (${bitmap.cacheEpoch ?? 'none'}) < minCacheEpoch (${minCacheEpoch}).`,
        })
        continue
      }

      const remainingMs = expiresAtMs - now
      if (remainingMs <= 0) {
        healthy = false
        tiersToRefresh.push(tier.id)
        statuses.push({
          tierId: tier.id,
          volatility: tier.volatility,
          effect: tier.effect,
          state: 'expired',
          required,
          cacheEpoch: bitmap.cacheEpoch,
          minCacheEpoch,
          expiresAt: bitmap.expiresAt,
          remainingMs: 0,
          reason: `Tier '${tier.id}' expired at ${bitmap.expiresAt}.`,
        })
        continue
      }

      if (remainingMs <= refreshAheadMs) {
        tiersToRefresh.push(tier.id)
        statuses.push({
          tierId: tier.id,
          volatility: tier.volatility,
          effect: tier.effect,
          state: 'expiring_soon',
          required,
          cacheEpoch: bitmap.cacheEpoch,
          minCacheEpoch,
          expiresAt: bitmap.expiresAt,
          remainingMs,
          reason: `Tier '${tier.id}' expires within proactive refresh window (${remainingMs}ms <= ${refreshAheadMs}ms).`,
        })
        continue
      }

      statuses.push({
        tierId: tier.id,
        volatility: tier.volatility,
        effect: tier.effect,
        state: 'fresh',
        required,
        cacheEpoch: bitmap.cacheEpoch,
        minCacheEpoch,
        expiresAt: bitmap.expiresAt,
        remainingMs,
      })
    }

    return {
      healthy,
      needsRefresh: tiersToRefresh.length > 0,
      tiersToRefresh,
      statuses,
    }
  }

  computeBundleFingerprint(bundle: LayeredBitmapBundle, orgOverride?: string): string {
    const basePrefix = this.index.shardPrefix(orgOverride ?? bundle.org)
    const parts: string[] = [basePrefix, this.index.schemaVersion]
    for (const tier of this.tiers) {
      const minEpoch = this.getTierEpoch(tier.id)
      const bm = bundle.layers[tier.id]
      if (!bm) {
        parts.push(`${tier.id}:none:${minEpoch}`)
      } else {
        parts.push(
          `${tier.id}:${bm.signature}:${bm.cacheEpoch ?? 'none'}:${bm.expiresAt}:${minEpoch}`,
        )
      }
    }
    return parts.join('|')
  }

  /**
   * Single-flight selective auto-refresh for short-TTL (`ephemeral` 1s / `hot` 30s) or
   * epoch-drifted tiers without touching fresh Cold tiers:
   *   1. Coalesces concurrent requests for the same `(org, subjectId, tierId, minCacheEpoch)`
   *      into ONE `fetchTier` call (eliminates thundering herds on 1-second leases).
   *   2. Blocking refresh for `'expired' | 'stale_epoch' | 'missing' (required) | 'invalid'`.
   *   3. Non-blocking proactive background refresh for `'expiring_soon'` (`refreshAheadMs`)
   *      unless `awaitProactiveRefresh: true` is specified.
   *   4. Fail-closed on upstream refresh failure unless the tier explicitly opts into a
   *      bounded `graceWindowMs` (only for `'expired'`, NEVER for `'stale_epoch'`).
   */
  async resolveBundleWithRefresh(
    bundle: LayeredBitmapBundle,
    fetchTier: BitmapTierFetcher,
    options?: ResolveBundleWithRefreshOptions,
  ): Promise<ResolveBundleWithRefreshResult> {
    const now = options?.now ?? this.nowFn()
    const effectiveOrg = options?.org ?? bundle.org
    const planBefore = this.planRefresh(bundle, now)

    if (!planBefore.needsRefresh) {
      return {
        bundle,
        refreshedTiers: [],
        backgroundRefreshesStarted: [],
        graceFallbackTiers: [],
        planBefore,
      }
    }

    const blockingStatuses: BitmapTierStatus[] = []
    const proactiveStatuses: BitmapTierStatus[] = []

    for (const status of planBefore.statuses) {
      if (!planBefore.tiersToRefresh.includes(status.tierId)) continue
      if (status.state === 'expiring_soon' && !options?.awaitProactiveRefresh) {
        proactiveStatuses.push(status)
      } else {
        blockingStatuses.push(status)
      }
    }

    const runSingleFlightFetch = (
      status: BitmapTierStatus,
      currentBundle: LayeredBitmapBundle,
    ): Promise<VersionedBitmap | undefined> => {
      const tier = this.getTier(status.tierId)
      const flightKey = `${effectiveOrg ?? ''}::${currentBundle.subjectId ?? ''}::${tier.id}::e=${status.minCacheEpoch}`
      const existing = this.inFlightRefreshes.get(flightKey)
      if (existing) {
        return existing
      }
      const promise = Promise.resolve()
        .then(() =>
          fetchTier({
            tierId: tier.id,
            tier,
            reason: status.state,
            bundle: currentBundle,
            org: effectiveOrg,
            minCacheEpoch: status.minCacheEpoch,
            nowMs: now,
          }),
        )
        .finally(() => {
          this.inFlightRefreshes.delete(flightKey)
        })
      this.inFlightRefreshes.set(flightKey, promise)
      return promise
    }

    let nextBundle = bundle
    const refreshedTiers: string[] = []
    const graceFallbackTiers: string[] = []

    if (blockingStatuses.length > 0) {
      const settled = await Promise.all(
        blockingStatuses.map(async (status) => {
          try {
            const bm = await runSingleFlightFetch(status, bundle)
            return { status, bm, failed: false }
          } catch {
            return { status, bm: undefined, failed: true }
          }
        }),
      )

      for (const item of settled) {
        if (item.bm !== undefined) {
          nextBundle = this.patchBundleLayer(nextBundle, item.status.tierId, item.bm)
          refreshedTiers.push(item.status.tierId)
        } else {
          const tier = this.getTier(item.status.tierId)
          const prevBm = bundle.layers[item.status.tierId]
          const graceMs = tier.graceWindowMs ?? 0
          if (
            item.status.state === 'expired' &&
            graceMs > 0 &&
            prevBm !== undefined &&
            Number.isFinite(Date.parse(prevBm.expiresAt)) &&
            now - Date.parse(prevBm.expiresAt) <= graceMs
          ) {
            graceFallbackTiers.push(item.status.tierId)
          }
        }
      }

      if (refreshedTiers.length > 0 && options?.onBundleUpdated) {
        await options.onBundleUpdated(nextBundle, refreshedTiers)
      }
    }

    const backgroundRefreshesStarted: string[] = []
    if (proactiveStatuses.length > 0) {
      const snapshotBundle = nextBundle
      for (const status of proactiveStatuses) {
        backgroundRefreshesStarted.push(status.tierId)
        void runSingleFlightFetch(status, snapshotBundle)
          .then(async (bm) => {
            if (bm !== undefined && options?.onBundleUpdated) {
              const patched = this.patchBundleLayer(snapshotBundle, status.tierId, bm)
              await options.onBundleUpdated(patched, [status.tierId])
            }
          })
          .catch((err) => {
            options?.onBackgroundRefreshError?.(status.tierId, err)
          })
      }
    }

    return {
      bundle: nextBundle,
      refreshedTiers,
      backgroundRefreshesStarted,
      graceFallbackTiers,
      planBefore,
    }
  }

  /**
   * Verifies every present tier bitmap (with per-tier secret, key rotation, `#tier=<id>`
   * prefix binding, `schemaVersion`, `minCacheEpoch`, TTL, and exact bit-width) and resolves:
   *   `effective = ((OR allow) & (AND ceiling)) & ~(OR deny)`
   * Uses bounded fingerprint memoization so repeated O(1) requests skip WebCrypto verification
   * until a tier's signature, epoch, or expiry changes.
   */
  async composeEffectiveMask(
    bundle: LayeredBitmapBundle,
    options?: {
      readonly org?: string | undefined
      readonly now?: number | undefined
      readonly skipCache?: boolean | undefined
      /**
       * Optional set of tier IDs explicitly permitted to honor their bounded `graceWindowMs`
       * during a failed refresh (never bypasses signature, prefix, schemaVersion, or cacheEpoch).
       */
      readonly graceFallbackTiers?: readonly string[] | undefined
    },
  ): Promise<LayeredBitmapComposeResult> {
    const now = options?.now ?? this.nowFn()
    const effectiveOrg = options?.org ?? bundle.org
    const graceSet =
      options?.graceFallbackTiers && options.graceFallbackTiers.length > 0
        ? new Set(options.graceFallbackTiers)
        : undefined
    const fingerprint = this.computeBundleFingerprint(bundle, effectiveOrg)

    if (!options?.skipCache && !graceSet && this.maxCacheEntries > 0) {
      const cached = this.cache.get(fingerprint)
      if (cached && now < cached.minExpiresAtMs) {
        return {
          ok: true,
          effectiveMask: cached.effectiveMask,
          allowMask: cached.allowMask,
          ...(cached.ceilingMask ? { ceilingMask: cached.ceilingMask } : {}),
          denyMask: cached.denyMask,
          activeTiers: cached.activeTiers,
          fingerprint,
          fromCache: true,
        }
      }
      if (cached) {
        this.cache.delete(fingerprint)
      }
    }

    const basePrefix = this.index.shardPrefix(effectiveOrg)
    const expectedByteLen = Math.ceil(this.index.slotsPerShard / 8)
    let allowMask = createBitMask(this.index.slotsPerShard)
    let ceilingMask: Uint8Array | undefined
    let denyMask = createBitMask(this.index.slotsPerShard)
    const activeTiers: string[] = []
    let minExpiresAtMs = Number.POSITIVE_INFINITY

    for (const tier of this.tiers) {
      const bitmap = bundle.layers[tier.id]
      const minCacheEpoch = this.getTierEpoch(tier.id)

      if (!bitmap) {
        if (tier.required) {
          const httpStatus: 401 | 403 | 503 =
            tier.missingHttpStatus ?? (tier.effect === 'deny' ? 503 : 401)
          return {
            ok: false,
            code: 'BITMAP_TIER_MISSING',
            tierId: tier.id,
            httpStatus,
            reason: `Required bitmap tier '${tier.id}' (${tier.volatility}/${tier.effect}) is missing.`,
          }
        }
        continue
      }

      if (bitmap.cacheEpoch === undefined || bitmap.cacheEpoch < minCacheEpoch) {
        return {
          ok: false,
          code: 'BITMAP_TIER_STALE_EPOCH',
          tierId: tier.id,
          httpStatus: 401,
          reason: `Bitmap tier '${tier.id}' cacheEpoch (${bitmap.cacheEpoch ?? 'none'}) is stale (< ${minCacheEpoch}).`,
        }
      }

      const expectedPrefix = tieredShardPrefix(basePrefix, tier.id)
      const graceMs = graceSet?.has(tier.id) ? (tier.graceWindowMs ?? 0) : 0
      const verifyNow =
        graceMs > 0 &&
        Number.isFinite(Date.parse(bitmap.expiresAt)) &&
        now >= Date.parse(bitmap.expiresAt) &&
        now - Date.parse(bitmap.expiresAt) <= graceMs
          ? Date.parse(bitmap.expiresAt) - 1
          : now

      const verified = await verifyVersionedBitmap({
        bitmap,
        secret: tier.secret ?? this.defaultSecret,
        previousSecrets: tier.previousSecrets ?? this.defaultPreviousSecrets,
        expectedPrefix,
        expectedSchemaVersion: this.index.schemaVersion,
        minCacheEpoch,
        now: verifyNow,
      })

      if (!verified.ok) {
        const httpStatus: 401 | 403 | 503 =
          verified.code === 'BITMAP_SIGNATURE_MISMATCH'
            ? 503
            : verified.code === 'BITMAP_EXPIRED' || verified.code === 'SCHEMA_VERSION_MISMATCH'
              ? 401
              : 403
        return {
          ok: false,
          code: verified.code,
          tierId: tier.id,
          httpStatus,
          reason: `[tier:${tier.id}] ${verified.reason}`,
        }
      }

      if (verified.mask.byteLength !== expectedByteLen) {
        return {
          ok: false,
          code: 'BITMAP_INVALID_FORMAT',
          tierId: tier.id,
          httpStatus: 403,
          reason: `[tier:${tier.id}] Expected ${expectedByteLen}-byte mask, got ${verified.mask.byteLength}.`,
        }
      }

      const expMs = Date.parse(bitmap.expiresAt)
      if (expMs < minExpiresAtMs) {
        minExpiresAtMs = expMs
      }

      activeTiers.push(tier.id)
      if (tier.effect === 'allow') {
        allowMask = bitMaskOr(allowMask, verified.mask)
      } else if (tier.effect === 'ceiling') {
        ceilingMask = ceilingMask ? bitMaskAnd(ceilingMask, verified.mask) : verified.mask
      } else {
        denyMask = bitMaskOr(denyMask, verified.mask)
      }
    }

    const cappedAllow = ceilingMask ? bitMaskAnd(allowMask, ceilingMask) : allowMask
    const effectiveMask = bitMaskAndNot(cappedAllow, denyMask)

    if (this.maxCacheEntries > 0 && Number.isFinite(minExpiresAtMs)) {
      if (this.cache.size >= this.maxCacheEntries) {
        const oldestKey = this.cache.keys().next().value
        if (oldestKey !== undefined) {
          this.cache.delete(oldestKey)
        }
      }
      this.cache.set(fingerprint, {
        effectiveMask,
        allowMask,
        ...(ceilingMask ? { ceilingMask } : {}),
        denyMask,
        activeTiers,
        minExpiresAtMs,
      })
    }

    return {
      ok: true,
      effectiveMask,
      allowMask,
      ...(ceilingMask ? { ceilingMask } : {}),
      denyMask,
      activeTiers,
      fingerprint,
      fromCache: false,
    }
  }

  /**
   * Evaluates a single `(surface, resourceType, action)` coordinate against the multi-tier
   * bitmap bundle in O(1), enforcing Structural Zero and reporting the exact causal denial
   * code (`BITMAP_DENIED_BY_REVOCATION` vs `BITMAP_DENIED_BY_CEILING` vs `BITMAP_PERMISSION_DENIED`).
   */
  async checkLayeredPermission(args: {
    readonly bundle: LayeredBitmapBundle
    readonly query: ScopedDisjointGrant
    readonly org?: string | undefined
    readonly now?: number | undefined
    readonly graceFallbackTiers?: readonly string[] | undefined
  }): Promise<LayeredPermissionCheckResult> {
    if (!this.index.hasOperation(args.query.surface, args.query.resourceType, args.query.action)) {
      return {
        allowed: false,
        code: 'STRUCTURAL_ZERO',
        httpStatus: 403,
        reason: `Structural-zero operation '${args.query.surface}:${args.query.resourceType}.${args.query.action}' is denied fail-closed.`,
      }
    }

    const composed = await this.composeEffectiveMask(args.bundle, {
      org: args.org,
      now: args.now,
      graceFallbackTiers: args.graceFallbackTiers,
    })
    if (!composed.ok) {
      return {
        allowed: false,
        code: composed.code,
        ...(composed.tierId ? { tierId: composed.tierId } : {}),
        httpStatus: composed.httpStatus,
        reason: composed.reason,
      }
    }

    const addr = this.index.resolveAddress(
      args.query.surface,
      args.query.resourceType,
      args.query.action,
    )

    if (hasBit(composed.effectiveMask, addr)) {
      return {
        allowed: true,
        activeTiers: composed.activeTiers,
        fromCache: composed.fromCache,
      }
    }

    if (hasBit(composed.denyMask, addr)) {
      return {
        allowed: false,
        code: 'BITMAP_DENIED_BY_REVOCATION',
        httpStatus: 403,
        reason: `Hot deny/revocation tier explicitly blocked '${args.query.surface}:${args.query.resourceType}.${args.query.action}'.`,
      }
    }

    if (
      hasBit(composed.allowMask, addr) &&
      composed.ceilingMask !== undefined &&
      !hasBit(composed.ceilingMask, addr)
    ) {
      return {
        allowed: false,
        code: 'BITMAP_DENIED_BY_CEILING',
        httpStatus: 403,
        reason: `Ceiling tier capped '${args.query.surface}:${args.query.resourceType}.${args.query.action}'.`,
      }
    }

    return {
      allowed: false,
      code: 'BITMAP_PERMISSION_DENIED',
      httpStatus: 403,
      reason: `No allow tier grants '${args.query.surface}:${args.query.resourceType}.${args.query.action}'.`,
    }
  }
}

export interface CreateLayeredCoordBitmapAspectOptions<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly manager: LayeredBitmapManager
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
  readonly skip?: ((jp: AopJoinPoint<TInput, TMeta>) => boolean) | undefined
  /** Resolves the caller's multi-tier `LayeredBitmapBundle` (Cold baseline + Warm overlay/ceiling + Hot revocation + Ephemeral lease). */
  readonly resolveBundle: (
    jp: AopJoinPoint<TInput, TMeta>,
  ) => Promise<LayeredBitmapBundle | null | undefined> | LayeredBitmapBundle | null | undefined
  /**
   * Optional selective tier fetcher enabling single-flight auto-refresh for ultra-short
   * (`ephemeral` 1s / `hot` 30s) or epoch-drifted tiers without re-fetching Cold baselines.
   */
  readonly fetchTier?: BitmapTierFetcher | undefined
  /** Invoked whenever `fetchTier` refreshes one or more tiers (persist updated bundle to cache/session). */
  readonly onBundleUpdated?: ((
    jp: AopJoinPoint<TInput, TMeta>,
    nextBundle: LayeredBitmapBundle,
    refreshedTiers: readonly string[],
  ) => void | Promise<void>) | undefined
  readonly onBackgroundRefreshError?: ((tierId: string, error: unknown) => void) | undefined
  /** Extracts the `(surface, resourceType, action, org?)` coordinates for this request. */
  readonly resolveQuery: (
    jp: AopJoinPoint<TInput, TMeta>,
  ) => (ScopedDisjointGrant & { readonly org?: string | undefined }) | null | undefined
  readonly onDenied?: ((
    jp: AopJoinPoint<TInput, TMeta>,
    error: CoordPermissionError,
  ) => Promise<TResult> | TResult) | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Pass-1 O(1) Multi-Tier Layered Coordinate-Bitmap AOP Aspect (`AOP_ORDER.PASS1_MATRIX = 22`).
 * Evaluates Cold/Warm/Hot/Ephemeral separated bitmaps via `((allow_OR & ceiling_AND) & ~deny_OR)`
 * with optional single-flight selective auto-refresh, ZERO external ReBAC RPCs, and causal denial
 * reporting into the `#20` Observation Plane.
 */
export function createLayeredCoordBitmapAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateLayeredCoordBitmapAspectOptions<TInput, TResult, TMeta>,
): AopAspect<TInput, TResult, TMeta> {
  return {
    id: options.id ?? 'pass1:layered-coord-bitmap',
    description: `Pass 1 O(1) Multi-Tier Layered Bitmap guard (${options.manager.index.serviceId})`,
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

      let bundle = await options.resolveBundle(jp)
      if (!bundle) {
        jp.attributes[AUTHZ_ATTR_PASS_LAYER] = 'pass1_bitmap'
        jp.attributes[AUTHZ_ATTR_REBAC_CALLED] = false
        jp.attributes[AUTHZ_ATTR_DENY_REASON] = 'BITMAP_MISSING'
        const err = new CoordPermissionError({
          code: 'BITMAP_MISSING',
          message: `Missing LayeredBitmapBundle for '${query.resourceType}.${query.action}'.`,
          httpStatus: 403,
        })
        if (options.onDenied) return await options.onDenied(jp, err)
        throw err
      }

      let graceFallbackTiers: readonly string[] | undefined
      if (options.fetchTier) {
        const refreshed = await options.manager.resolveBundleWithRefresh(bundle, options.fetchTier, {
          org: query.org ?? jp.tenant,
          now: options.now?.(),
          ...(options.onBundleUpdated
            ? {
                onBundleUpdated: (nextBundle, tiers) =>
                  options.onBundleUpdated!(jp, nextBundle, tiers),
              }
            : {}),
          onBackgroundRefreshError: options.onBackgroundRefreshError,
        })
        bundle = refreshed.bundle
        if (refreshed.graceFallbackTiers.length > 0) {
          graceFallbackTiers = refreshed.graceFallbackTiers
        }
      }

      const res = await options.manager.checkLayeredPermission({
        bundle,
        query,
        org: query.org ?? jp.tenant,
        now: options.now?.(),
        graceFallbackTiers,
      })

      jp.attributes[AUTHZ_ATTR_PASS_LAYER] = 'pass1_bitmap'
      if (jp.attributes[AUTHZ_ATTR_REBAC_CALLED] === undefined) {
        jp.attributes[AUTHZ_ATTR_REBAC_CALLED] = false
      }

      if (!res.allowed) {
        jp.attributes[AUTHZ_ATTR_DENY_REASON] = res.code
        const err = new CoordPermissionError({
          code: res.code,
          message: res.reason,
          httpStatus: res.httpStatus,
          ...(res.tierId ? { tierId: res.tierId } : {}),
        })
        if (options.onDenied) return await options.onDenied(jp, err)
        throw err
      }

      return proceed()
    },
  }
}
