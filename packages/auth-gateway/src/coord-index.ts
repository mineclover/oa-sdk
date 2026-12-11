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

export class CoordPermissionError extends Error {
  readonly code: CoordPermissionFailureCode
  readonly httpStatus: 401 | 403 | 503
  readonly jsonRpcCode: number

  constructor(params: {
    readonly code: CoordPermissionFailureCode
    readonly message: string
    readonly httpStatus?: 401 | 403 | 503 | undefined
  }) {
    super(params.message)
    this.name = 'CoordPermissionError'
    this.code = params.code
    this.httpStatus =
      params.httpStatus ??
      (params.code === 'BITMAP_EXPIRED' || params.code === 'SCHEMA_VERSION_MISMATCH'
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
  readonly ttlMs: number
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
  if (!Number.isFinite(args.ttlMs) || args.ttlMs <= 0) {
    throw new Error(`VersionedBitmap ttlMs must be positive; got '${args.ttlMs}'.`)
  }
  const secretLen =
    typeof args.secret === 'string'
      ? new TextEncoder().encode(args.secret).byteLength
      : args.secret.byteLength
  if (secretLen < 16) {
    throw new Error('VersionedBitmap HMAC secret must be at least 16 bytes.')
  }

  const nowMs = args.now ?? Date.now()
  const issuedAt = new Date(nowMs).toISOString()
  const expiresAt = new Date(nowMs + args.ttlMs).toISOString()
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
