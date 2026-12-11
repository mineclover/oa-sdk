import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AOP_ORDER,
  AuthzObservationPlane,
  DisjointUnionIndex,
  InMemoryResourceLifecycleStore,
  InvalidLifecycleTransitionError,
  LayeredBitmapManager,
  MatrixPermissionError,
  PermissionMatrixAuthority,
  ScopedDisjointPermissionIndex,
  WeightedIndex,
  bitMaskAndNot,
  bitMaskNot,
  buildBitMask,
  canonicalLifecycleResourceKey,
  compileMatrixDenyIndex,
  computeMatrixEtag,
  createAuthEngine,
  createAuthGateway,
  createCoordBitmapAspect,
  createEdgeAuthzGuard,
  createLayeredCoordBitmapAspect,
  createMatrixPermissionAspect,
  createPartialBinder,
  createPass2LifecycleAspect,
  createStandardBitmapTiers,
  evaluateLifecyclePass2,
  getJoinPointPrincipal,
  hasBit,
  isDeniedByMatrixIndex,
  issueVersionedBitmap,
  popcountBitMask,
  previewMatrixDiff,
  signPermissionMatrix,
  tieredShardPrefix,
  verifyPermissionMatrix,
  verifyVersionedBitmap,
  type GatewayAspect,
  type LayeredBitmapBundle,
  type VersionedBitmap,
} from '../src/index.js'

const BITMAP_SECRET_V1 = 'bitmap-hmac-secret-v1-32-bytes-minimum!'
const BITMAP_SECRET_V2 = 'bitmap-hmac-secret-v2-32-bytes-minimum!'
const MATRIX_SECRET_V1 = 'matrix-hmac-secret-v1-32-bytes-minimum!'
const MATRIX_SECRET_V2 = 'matrix-hmac-secret-v2-32-bytes-minimum!'

describe('@oa-sdk/auth-gateway — Standalone Pure Web-Standard AOP, Coordinate Bitmap, Matrix, FSM & Edge Guard', () => {
  it('1. verifies all 8 pure Web-Standard bundles contain zero node:* imports and zero Buffer references', () => {
    const pureBundles = [
      'dist/aop/index.js',
      'dist/coord-index/index.js',
      'dist/matrix/index.js',
      'dist/fsm/index.js',
      'dist/edge-guard/index.js',
      'dist/auth/index.js',
      'dist/gateway/index.js',
      'dist/edge/index.js',
    ]
    for (const rel of pureBundles) {
      const fullPath = resolve(process.cwd(), rel)
      expect(existsSync(fullPath), `Missing built bundle: ${rel}`).toBe(true)
      const code = readFileSync(fullPath, 'utf8')
      expect(code, `${rel} must not import node:*`).not.toMatch(/from\s+["']node:/)
      expect(code, `${rel} must not reference Buffer.`).not.toMatch(/\bBuffer\./)
      expect(code, `${rel} must not require node:*`).not.toMatch(/require\(["']node:/)
    }
  })

  it('2. implements qa-sdk WeightedIndex, DisjointUnionIndex, PartialBinder, ScopedDisjointPermissionIndex & WebCrypto VersionedBitmap', async () => {
    // WeightedIndex round-trip & bounds
    const wi = new WeightedIndex([2, 3, 4], ['org', 'surface', 'action'])
    expect(wi.size).toBe(24)
    expect(wi.strides).toEqual([12, 4, 1])
    for (let addr = 0; addr < wi.size; addr += 1) {
      expect(wi.encode(wi.decode(addr))).toBe(addr)
    }
    expect(() => wi.encode([3, 1, 1])).toThrow()

    // DisjointUnionIndex avoids Cartesian product explosion
    const union = new DisjointUnionIndex([
      { kind: 'document', shape: [3, 2] }, // 6 slots
      { kind: 'transaction', shape: [2] }, // 2 slots
    ])
    expect(union.totalSize).toBe(8)
    const docAddr = union.encode('document', [2, 2])
    const txnAddr = union.encode('transaction', [2])
    expect(union.decode(docAddr)).toEqual({ kind: 'document', coords: [2, 2] })
    expect(union.decode(txnAddr)).toEqual({ kind: 'transaction', coords: [2] })
    expect(() => union.encode('unknown_kind', [1])).toThrow(/Unknown union kind/)

    // PartialBinder curried fixed-axis baseOffset caching
    const binder = createPartialBinder(
      [
        { name: 'org', values: ['main', 'acme'] },
        { name: 'service', values: ['svc-a', 'svc-b'] },
        { name: 'surface', values: ['mcp', 'studio'] },
        { name: 'action', values: ['read', 'write'] },
      ],
      { org: 'acme', service: 'svc-b' },
    )
    expect(binder.free).toEqual(['surface', 'action'])
    const chained = binder.bind({ surface: 'studio' })
    expect(chained.resolveId({ action: 'write' })).toBe(
      binder.resolveId({ surface: 'studio', action: 'write' }),
    )

    // Bitmask primitives
    const mask = buildBitMask(16, [0, 5, 15])
    expect(hasBit(mask, 0)).toBe(true)
    expect(hasBit(mask, 5)).toBe(true)
    expect(hasBit(mask, 6)).toBe(false)
    expect(popcountBitMask(mask)).toBe(3)

    // ScopedDisjointPermissionIndex shard isolation + Structural-Zero fail-closed
    const index = new ScopedDisjointPermissionIndex({
      serviceId: 'spec-ops',
      defaultOrg: 'main',
      surfaces: ['mcp', 'studio', 'filesystem'],
      resources: [
        { resourceType: 'document', actions: ['read', 'write'] },
        { resourceType: 'vault', actions: ['commit'] },
      ],
      schemaVersion: 'sdv1',
    })
    expect(index.slotsPerShard).toBe(3 * 2 + 3 * 1) // 9 slots vs 3*2*3 = 18 Cartesian
    expect(index.densityRatio).toBe(0.5)
    expect(index.shardPrefix('main')).toBe('shard:spec-ops')
    expect(index.shardPrefix('tenant-b')).toBe('shard:spec-ops::tenant-b')

    const nowMs = 1_750_000_000_000
    const bitmap = await index.issueShardBitmap({
      org: 'tenant-b',
      grants: [
        { surface: 'mcp', resourceType: 'document', action: 'read' },
        { surface: 'studio', resourceType: 'vault', action: 'commit' },
      ],
      secret: BITMAP_SECRET_V1,
      ttlMs: 60_000,
      now: nowMs,
      cacheEpoch: 3,
    })

    // Granted coord passes
    const okRes = await index.checkShardBitmap({
      org: 'tenant-b',
      bitmap,
      query: { surface: 'mcp', resourceType: 'document', action: 'read' },
      secret: BITMAP_SECRET_V1,
      minCacheEpoch: 3,
      now: nowMs + 1000,
    })
    expect(okRes.allowed).toBe(true)

    // Dual-accept key rotation with previousSecrets passes
    const rotatedRes = await index.checkShardBitmap({
      org: 'tenant-b',
      bitmap,
      query: { surface: 'mcp', resourceType: 'document', action: 'read' },
      secret: BITMAP_SECRET_V2,
      previousSecrets: [BITMAP_SECRET_V1],
      now: nowMs + 1000,
    })
    expect(rotatedRes.allowed).toBe(true)

    // Cross-tenant shard replay rejected (`SHARD_SCOPE_MISMATCH`)
    const replayRes = await index.checkShardBitmap({
      org: 'main',
      bitmap,
      query: { surface: 'mcp', resourceType: 'document', action: 'read' },
      secret: BITMAP_SECRET_V1,
      now: nowMs + 1000,
    })
    expect(replayRes.allowed).toBe(false)
    expect(replayRes.code).toBe('SHARD_SCOPE_MISMATCH')

    // Undeclared operation (`vault.delete`) rejected as STRUCTURAL_ZERO
    const structZero = await index.checkShardBitmap({
      org: 'tenant-b',
      bitmap,
      query: { surface: 'studio', resourceType: 'vault', action: 'delete' },
      secret: BITMAP_SECRET_V1,
      now: nowMs + 1000,
    })
    expect(structZero.allowed).toBe(false)
    expect(structZero.code).toBe('STRUCTURAL_ZERO')

    // Stale cacheEpoch rejected
    const staleEpoch = await index.checkShardBitmap({
      org: 'tenant-b',
      bitmap,
      query: { surface: 'mcp', resourceType: 'document', action: 'read' },
      secret: BITMAP_SECRET_V1,
      minCacheEpoch: 4,
      now: nowMs + 1000,
    })
    expect(staleEpoch.allowed).toBe(false)
    expect(staleEpoch.code).toBe('BITMAP_EXPIRED')

    // Expired bitmap rejected
    const expired = await verifyVersionedBitmap({
      bitmap,
      secret: BITMAP_SECRET_V1,
      now: nowMs + 61_000,
    })
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.code).toBe('BITMAP_EXPIRED')

    // Standalone issueVersionedBitmap + tamper check
    const rawBm = await issueVersionedBitmap({
      prefix: 'shard:demo',
      schemaVersion: 'v2',
      mask,
      issuer: 'test',
      ttlMs: 30_000,
      secret: BITMAP_SECRET_V1,
      now: nowMs,
    })
    const tampered: VersionedBitmap = { ...rawBm, signature: `${rawBm.signature.slice(0, -1)}0` }
    const tamperVerify = await verifyVersionedBitmap({
      bitmap: tampered,
      secret: BITMAP_SECRET_V1,
      now: nowMs + 100,
    })
    expect(tamperVerify.ok).toBe(false)
  })

  it('3. verifies Signed Permission Matrix, O(1) Deny Index, Dry-Run Diff, Dual-Accept Rotation & Tamper Fail-Closed', async () => {
    const entriesV1 = [
      {
        subjectType: 'role' as const,
        subjectId: 'reviewer',
        resourceType: 'document',
        action: 'read',
        surface: '*',
        effect: 'allow' as const,
      },
      {
        tenantId: 'tenant-a',
        subjectType: 'user' as const,
        subjectId: 'user:mallory',
        resourceType: 'document',
        action: 'write',
        surface: 'mcp',
        effect: 'deny' as const,
      },
    ]
    const etag1 = await computeMatrixEtag(entriesV1, 1)
    const signedV1 = await signPermissionMatrix(
      {
        serviceId: 'spec-ops',
        schemaVersion: 'mv1',
        revision: 1,
        etag: etag1,
        updatedAt: '2026-12-11T00:00:00.000Z',
        updatedBy: 'admin:ops',
        entries: entriesV1,
      },
      MATRIX_SECRET_V1,
    )

    expect((await verifyPermissionMatrix(signedV1, MATRIX_SECRET_V1)).valid).toBe(true)
    expect(
      (await verifyPermissionMatrix(signedV1, MATRIX_SECRET_V2, [MATRIX_SECRET_V1])).valid,
    ).toBe(true)

    const authority = new PermissionMatrixAuthority({ serviceId: 'spec-ops' })
    const applied = await authority.applySignedDocument(signedV1, MATRIX_SECRET_V1)
    expect(applied.revision).toBe(1)
    expect(applied.cacheEpoch).toBe(1)

    // O(1) deny check matches user+tenant+surface, does NOT affect other tenant
    const denyIdx = compileMatrixDenyIndex(entriesV1)
    expect(
      isDeniedByMatrixIndex(denyIdx, {
        userId: 'user:mallory',
        tenantId: 'tenant-a',
        resourceType: 'document',
        action: 'write',
        surface: 'mcp',
      }),
    ).toBe(true)
    expect(
      isDeniedByMatrixIndex(denyIdx, {
        userId: 'user:mallory',
        tenantId: 'tenant-b',
        resourceType: 'document',
        action: 'write',
        surface: 'mcp',
      }),
    ).toBe(false)

    // Dry-run diff preview produces zero side effects + role_wide_deny warning
    const entriesV2 = [
      ...entriesV1,
      {
        subjectType: 'role' as const,
        subjectId: 'reviewer',
        resourceType: 'document',
        action: 'delete',
        effect: 'deny' as const,
      },
    ]
    const diff = previewMatrixDiff(entriesV1, entriesV2, { serviceId: 'spec-ops' })
    expect(diff.summary.addedCount).toBe(1)
    expect(diff.summary.newlyDeniedCount).toBe(1)
    expect(diff.warnings.some((w) => w.startsWith('role_wide_deny:reviewer:document.delete'))).toBe(
      true,
    )
    expect(authority.getCacheEpoch()).toBe(1) // dry-run did not mutate authority

    // Tampered matrix rejected with HTTP 503 MATRIX_TAMPERED
    const tamperedDoc = { ...signedV1, revision: 2, signature: '0'.repeat(64) }
    await expect(authority.applySignedDocument(tamperedDoc, MATRIX_SECRET_V1)).rejects.toMatchObject({
      code: 'MATRIX_TAMPERED',
      httpStatus: 503,
    })

    // Revision regression rejected with HTTP 409 MATRIX_STALE_REVISION
    await expect(authority.applySignedDocument(signedV1, MATRIX_SECRET_V1)).rejects.toBeInstanceOf(
      MatrixPermissionError,
    )
  })

  it('4. enforces 3-State Unidirectional Lifecycle FSM, INV-01/02/03, and #20 Non-Circular Observation Plane', async () => {
    const store = new InMemoryResourceLifecycleStore()
    const key = canonicalLifecycleResourceKey({
      resourceType: 'document',
      resourceId: 'doc-42',
      tenantId: 'tenant-a',
      defaultTenant: 'main',
    })
    expect(key).toBe('org:tenant-a/document:doc-42')

    store.create({
      resourceKey: key,
      resourceType: 'document',
      resourceId: 'doc-42',
      ownerId: 'user:alice',
    })

    // UNREGISTERED: owner allowed (0 ReBAC calls), admin DENIED (INV-01 adminResourceBypass=false!)
    let rebacCalls = 0
    const rebac = () => {
      rebacCalls += 1
      return { allowed: true }
    }
    const ownerDraft = await evaluateLifecyclePass2({
      store,
      rebac,
      principalId: 'user:alice',
      roles: ['member'],
      tenantId: 'tenant-a',
      defaultTenant: 'main',
      surface: 'studio',
      resourceType: 'document',
      resourceId: 'doc-42',
      action: 'read',
    })
    expect(ownerDraft.allowed).toBe(true)
    expect(ownerDraft.rebacCalled).toBe(false)
    expect(rebacCalls).toBe(0)

    const adminDraft = await evaluateLifecyclePass2({
      store,
      rebac,
      principalId: 'user:superadmin',
      roles: ['admin'],
      tenantId: 'tenant-a',
      defaultTenant: 'main',
      surface: 'studio',
      resourceType: 'document',
      resourceId: 'doc-42',
      action: 'read',
    })
    expect(adminDraft.allowed).toBe(false)
    expect(adminDraft.code).toBe('UNREGISTERED_OWNER_ONLY')
    expect(adminDraft.rebacCalled).toBe(false)
    expect(rebacCalls).toBe(0)

    // REGISTERED: declarative local policy (0 ReBAC calls)
    store.register(key, { policyRef: 'team-read' })
    const registeredRead = await evaluateLifecyclePass2({
      store,
      rebac,
      registeredPolicyRule: (req) => req.roles.includes('reviewer') && req.action === 'read',
      principalId: 'user:bob',
      roles: ['reviewer'],
      tenantId: 'tenant-a',
      defaultTenant: 'main',
      surface: 'mcp',
      resourceType: 'document',
      resourceId: 'doc-42',
      action: 'read',
    })
    expect(registeredRead.allowed).toBe(true)
    expect(registeredRead.passLayer).toBe('pass2_registered')
    expect(registeredRead.rebacCalled).toBe(false)
    expect(rebacCalls).toBe(0)

    // DELEGATED: invokes ReBAC & permanently forbids reverse transition (409)
    store.delegate(key, { graphRootId: 'openfga:store-1:model-1' })
    expect(() => store.register(key)).toThrow(InvalidLifecycleTransitionError)

    const delegatedOk = await evaluateLifecyclePass2({
      store,
      rebac,
      principalId: 'user:bob',
      roles: ['reviewer'],
      tenantId: 'tenant-a',
      defaultTenant: 'main',
      surface: 'mcp',
      resourceType: 'document',
      resourceId: 'doc-42',
      action: 'write',
    })
    expect(delegatedOk.allowed).toBe(true)
    expect(delegatedOk.rebacCalled).toBe(true)
    expect(rebacCalls).toBe(1)

    // ReBAC outage fails closed with REBAC_UNAVAILABLE (INV-02)
    const failingRebac = () => {
      throw new Error('OpenFGA connection refused')
    }
    const outageRes = await evaluateLifecyclePass2({
      store,
      rebac: failingRebac,
      principalId: 'user:bob',
      roles: ['reviewer'],
      tenantId: 'tenant-a',
      defaultTenant: 'main',
      surface: 'mcp',
      resourceType: 'document',
      resourceId: 'doc-42',
      action: 'write',
    })
    expect(outageRes.allowed).toBe(false)
    expect(outageRes.code).toBe('REBAC_UNAVAILABLE')

    // #20 Observation Plane: Structural-Zero leak detection + Cramér's V orthogonality
    const plane = new AuthzObservationPlane({ capacity: 128 })
    for (let i = 0; i < 20; i += 1) {
      const surface = i % 2 === 0 ? 'mcp' : 'studio'
      const role = i < 10 ? 'editor' : 'guest'
      plane.record({
        timestamp: new Date().toISOString(),
        traceId: `t-${i}`,
        surface,
        operation: 'GET /docs',
        primaryRole: role,
        passLayer: role === 'editor' ? 'pass2_delegated' : 'pass1_matrix',
        rebacCalled: role === 'editor',
        outcome: role === 'editor' ? 'allow' : 'deny',
        durationMs: 1,
      })
    }
    expect(plane.detectStructuralZeroLeaks().healthy).toBe(true)
    // Surface vs outcome is orthogonal (V ~ 0 < 0.3)
    const surfOrtho = plane.analyzeOrthogonality({ rowDimension: 'surface' })
    expect(surfOrtho.status).toBe('evaluated')
    expect(surfOrtho.isOrthogonal).toBe(true)
    // Role vs outcome is strongly dependent (V = 1.0 >= 0.3)
    const roleOrtho = plane.analyzeOrthogonality({ rowDimension: 'primaryRole' })
    expect(roleOrtho.status).toBe('evaluated')
    expect(roleOrtho.isOrthogonal).toBe(false)

    // Inject intentional Structural-Zero leak (pass1_matrix with rebacCalled=true) -> caught!
    plane.record({
      timestamp: new Date().toISOString(),
      traceId: 'leak-1',
      surface: 'mcp',
      operation: 'GET /docs',
      passLayer: 'pass1_matrix',
      rebacCalled: true,
      outcome: 'deny',
      durationMs: 2,
    })
    const leakReport = plane.detectStructuralZeroLeaks()
    expect(leakReport.healthy).toBe(false)
    expect(leakReport.leakCount).toBe(1)
  })

  it('5. runs Edge Guard (double-slash normalization, scanner/DCR block, Origin defense, RFC 9728 PRM)', () => {
    const guard = createEdgeAuthzGuard({
      resourceUri: 'https://api.oa.local',
      allowedMethods: ['GET', 'POST'],
      allowedPathPrefixes: ['/api/v1/'],
      allowedOrigins: ['http://localhost:5173'],
      requireBearerPrefixes: ['/api/v1/'],
      protectedResourceMetadata: {
        resource: 'https://api.oa.local/mcp',
        authorization_servers: ['https://idp.oa.local/orgs/main'],
        scopes_supported: ['mcp:connect', 'docs:read'],
      },
    })

    // Scanner probe blocked 403
    const envProbe = guard.evaluateRequest(new Request('https://api.oa.local/.env'))
    expect(envProbe.action === 'respond' && envProbe.status === 403 && envProbe.code === 'scanner_blocked').toBe(true)

    // Double-slash public DCR bypass blocked 403
    const dcrProbe = guard.evaluateRequest(
      new Request('https://api.oa.local//api//oauth/register', { method: 'POST' }),
    )
    expect(dcrProbe.action === 'respond' && dcrProbe.status === 403 && dcrProbe.code === 'registration_disabled').toBe(true)

    // RFC 9728 PRM served directly with 200
    const prmRes = guard.evaluateRequest(
      new Request('https://api.oa.local/.well-known/oauth-protected-resource/mcp'),
    )
    expect(prmRes.action === 'respond' && prmRes.status === 200).toBe(true)

    // Disallowed method blocked 403 (Fetch-valid non-allowlisted method PROPFIND)
    const propfindRes = guard.evaluateRequest(
      new Request('https://api.oa.local/api/v1/docs', { method: 'PROPFIND' }),
    )
    expect(propfindRes.action === 'respond' && propfindRes.status === 403 && propfindRes.code === 'method_not_allowed').toBe(true)

    // Bad MCP Origin blocked 403 (DNS-Rebinding defense)
    const badOrigin = guard.evaluateRequest(
      new Request('https://api.oa.local/mcp', {
        method: 'POST',
        headers: { origin: 'https://evil.attacker' },
      }),
    )
    expect(badOrigin.action === 'respond' && badOrigin.status === 403 && badOrigin.code === 'invalid_origin').toBe(true)

    // Missing Bearer on /api/v1/* challenged with 401 + RFC 9728 WWW-Authenticate
    const unauth = guard.evaluateRequest(new Request('https://api.oa.local/api/v1/docs'))
    expect(unauth.action === 'respond' && unauth.status === 401).toBe(true)
    if (unauth.action === 'respond') {
      expect(unauth.headers['www-authenticate']).toContain('resource_metadata=')
    }

    // Valid authenticated request forwarded with security headers
    const ok = guard.evaluateRequest(
      new Request('https://api.oa.local//api/v1/docs', {
        headers: { authorization: 'Bearer valid-tok' },
      }),
    )
    expect(ok.action).toBe('forward')
    if (ok.action === 'forward') {
      expect(ok.normalizedPath).toBe('/api/v1/docs')
    }
  })

  it('6. weaves ALL 9 AOP layers end-to-end inside ONE createAuthGateway (Edge -> Auth -> CoordBitmap + Matrix -> Pass2 FSM/ReBAC -> RateLimit -> Sanitize -> Attenuation -> #20 Observation)', async () => {
    const authSecret = 'e2e-gw-signing-secret-32-bytes-minimum!'
    const engine = createAuthEngine({ signingKeys: { k1: authSecret }, issuer: 'oa-e2e' })

    // Pass 1a: Coordinate Bitmap Index
    const coordIndex = new ScopedDisjointPermissionIndex({
      serviceId: 'docs-api',
      defaultOrg: 'main',
      surfaces: ['studio', 'mcp'],
      resources: [{ resourceType: 'document', actions: ['read', 'write'] }],
      schemaVersion: 'sdv1',
    })

    // Pass 1b: Signed Permission Matrix Authority
    const matrixAuthority = new PermissionMatrixAuthority({ serviceId: 'docs-api' })

    // Pass 2: 3-State Lifecycle FSM + Mock OpenFGA ReBAC
    const lifecycleStore = new InMemoryResourceLifecycleStore()
    lifecycleStore.create({
      resourceKey: 'document:draft-1',
      resourceType: 'document',
      resourceId: 'draft-1',
      ownerId: 'user:alice',
    })
    lifecycleStore.create({
      resourceKey: 'document:shared-1',
      resourceType: 'document',
      resourceId: 'shared-1',
      ownerId: 'user:alice',
    })
    lifecycleStore.register('document:shared-1', { policyRef: 'default' })
    lifecycleStore.delegate('document:shared-1', { graphRootId: 'fga:1' })

    let rebacCallCount = 0
    let rebacDown = false
    const rebacGrants = new Set<string>(['user:bob|document:shared-1|read', 'user:bob|document:shared-1|write'])

    const observationPlane = new AuthzObservationPlane({ capacity: 256 })

    // Pre-issue user bitmaps (keyed by principalId)
    const bobBitmap = await coordIndex.issueShardBitmap({
      org: 'main',
      grants: [
        { surface: 'studio', resourceType: 'document', action: 'read' },
        { surface: 'studio', resourceType: 'document', action: 'write' },
      ],
      secret: BITMAP_SECRET_V1,
    })
    const bitmapsByUser = new Map<string, VersionedBitmap>([['user:bob', bobBitmap]])

    const parseDocAction = (
      method: string,
      pathname: string,
    ): { resourceType: string; resourceId: string; action: string } | null => {
      const m = /^\/docs\/([^/]+)(?:\/([^/]+))?$/.exec(pathname)
      if (!m) return null
      const resourceId = m[1]!
      const explicitAction = m[2]
      const action = explicitAction ?? (method === 'GET' ? 'read' : 'write')
      return { resourceType: 'document', resourceId, action }
    }

    const coordAspect: GatewayAspect = createCoordBitmapAspect({
      index: coordIndex,
      secret: BITMAP_SECRET_V1,
      resolveBitmap: (jp) => (jp.principalId ? bitmapsByUser.get(jp.principalId) : undefined),
      resolveQuery: (jp) => {
        const parsed = parseDocAction(jp.input.method.toUpperCase(), jp.meta.url.pathname)
        if (!parsed) return null
        return { surface: jp.surface, resourceType: parsed.resourceType, action: parsed.action }
      },
    })

    const matrixAspect: GatewayAspect = createMatrixPermissionAspect({
      authority: matrixAuthority,
      policy: 'deny-override',
      resolveQuery: (jp) => {
        const parsed = parseDocAction(jp.input.method.toUpperCase(), jp.meta.url.pathname)
        if (!parsed) return null
        const principal = getJoinPointPrincipal(jp)
        return {
          userId: jp.principalId,
          roles: principal?.roles,
          tenantId: jp.tenant,
          surface: jp.surface,
          resourceType: parsed.resourceType,
          action: parsed.action,
        }
      },
    })

    const pass2Aspect: GatewayAspect = createPass2LifecycleAspect({
      store: lifecycleStore,
      defaultTenant: 'main',
      rebac: (req) => {
        rebacCallCount += 1
        if (rebacDown) throw new Error('OpenFGA unavailable')
        return { allowed: rebacGrants.has(`${req.principalId}|${req.resourceKey}|${req.action}`) }
      },
      resolveResource: (jp) => parseDocAction(jp.input.method.toUpperCase(), jp.meta.url.pathname),
      resolveRoles: (jp) => getJoinPointPrincipal(jp)?.roles ?? [],
    })

    const gateway = createAuthGateway({
      engine,
      gatewayId: 'full-9-layer-gw',
      edgeGuard: {
        resourceUri: 'https://gw.local',
        allowedOrigins: ['http://localhost:5173'],
        protectedResourceMetadata: {
          resource: 'https://gw.local/mcp',
          authorization_servers: ['https://idp.local/orgs/main'],
        },
      },
      observationPlane,
      rateLimit: { maxRequests: 50, windowMs: 60_000 },
      aspects: [coordAspect, matrixAspect, pass2Aspect],
      routes: [
        {
          id: 'docs',
          pathPrefix: '/docs',
          surface: 'studio',
          requiredScopes: ['studio:read'],
          attenuateDownstream: true,
          attenuatedTtlSec: 30,
          handler: (req, ctx) =>
            new Response(
              JSON.stringify({
                ok: true,
                principal: ctx.principal?.id,
                attenuated: Boolean(ctx.attenuatedToken),
                spoofedHeaderStripped: req.headers.get('x-oa-principal-id') === ctx.principal?.id,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        },
      ],
    })

    // Confirm exact AOP aspect ordering
    expect(gateway.aspects.map((a) => `${a.id}@${a.order}`)).toEqual([
      'gateway:security-headers@10',
      'gateway:observation@12',
      'gateway:edge-guard@15',
      'gateway:auth@20',
      'pass1:coord-bitmap@22',
      'pass1:permission-matrix@22',
      'pass2:lifecycle-fsm@25',
      'gateway:rate-limit@30',
      'gateway:header-sanitization@40',
      'gateway:attenuation@50',
    ])

    const bobToken = await engine.issueToken({
      sub: 'user:bob',
      roles: ['admin'],
      scopes: ['studio:read'],
      surfaces: ['studio'],
      ttlSec: 300,
    })

    // 1. Edge Guard blocks scanner probe (0 ReBAC calls)
    const probeRes = await gateway.fetch(new Request('https://gw.local/.env'))
    expect(probeRes.status).toBe(403)
    expect(rebacCallCount).toBe(0)

    // 2. Edge Guard serves RFC 9728 PRM directly
    const prmRes = await gateway.fetch(
      new Request('https://gw.local/.well-known/oauth-protected-resource/mcp'),
    )
    expect(prmRes.status).toBe(200)

    // 3. Pass 1a CoordBitmap blocks undeclared action (`delete`) as STRUCTURAL_ZERO (0 ReBAC calls!)
    const structZeroRes = await gateway.fetch(
      new Request('https://gw.local/docs/shared-1/delete', {
        headers: { authorization: `Bearer ${bobToken}` },
      }),
    )
    expect(structZeroRes.status).toBe(403)
    expect(((await structZeroRes.json()) as { error: string }).error).toBe('STRUCTURAL_ZERO')
    expect(rebacCallCount).toBe(0)

    // 4. Pass 2 UNREGISTERED draft blocks non-owner admin (INV-01, 0 ReBAC calls!)
    const draftRes = await gateway.fetch(
      new Request('https://gw.local/docs/draft-1', {
        headers: { authorization: `Bearer ${bobToken}` },
      }),
    )
    expect(draftRes.status).toBe(403)
    expect(((await draftRes.json()) as { error: string }).error).toBe('UNREGISTERED_OWNER_ONLY')
    expect(rebacCallCount).toBe(0)

    // 5. Full happy path on DELEGATED shared-1: passes ALL 9 layers -> 200 with attenuated token!
    const okRes = await gateway.fetch(
      new Request('https://gw.local/docs/shared-1', {
        headers: {
          authorization: `Bearer ${bobToken}`,
          'x-oa-principal-id': 'spoofed:attacker',
        },
      }),
    )
    expect(okRes.status).toBe(200)
    const okBody = (await okRes.json()) as {
      ok: boolean
      principal: string
      attenuated: boolean
      spoofedHeaderStripped: boolean
    }
    expect(okBody).toEqual({
      ok: true,
      principal: 'user:bob',
      attenuated: true,
      spoofedHeaderStripped: true,
    })
    expect(rebacCallCount).toBe(1)

    // 6. Hot-swap Signed Permission Matrix kill-switch blocks user:bob in Pass 1 (0 additional ReBAC calls!)
    const killEntries = [
      {
        subjectType: 'user' as const,
        subjectId: 'user:bob',
        resourceType: 'document',
        action: 'read',
        surface: 'studio',
        effect: 'deny' as const,
      },
    ]
    const killDoc = await signPermissionMatrix(
      {
        serviceId: 'docs-api',
        schemaVersion: 'mv1',
        revision: 1,
        etag: await computeMatrixEtag(killEntries, 1),
        updatedAt: new Date().toISOString(),
        updatedBy: 'secops:kill',
        entries: killEntries,
      },
      MATRIX_SECRET_V1,
    )
    await matrixAuthority.applySignedDocument(killDoc, MATRIX_SECRET_V1)

    const killedRes = await gateway.fetch(
      new Request('https://gw.local/docs/shared-1', {
        headers: { authorization: `Bearer ${bobToken}` },
      }),
    )
    expect(killedRes.status).toBe(403)
    expect(((await killedRes.json()) as { error: string }).error).toBe('MATRIX_DENIED')
    expect(rebacCallCount).toBe(1) // ZERO extra ReBAC calls!

    // 7. ReBAC outage on write (not kill-switched) fails closed with 503 REBAC_UNAVAILABLE
    rebacDown = true
    const outageRes = await gateway.fetch(
      new Request('https://gw.local/docs/shared-1', {
        method: 'POST',
        headers: { authorization: `Bearer ${bobToken}` },
      }),
    )
    expect(outageRes.status).toBe(503)
    expect(((await outageRes.json()) as { error: string }).error).toBe('REBAC_UNAVAILABLE')

    // 8. #20 Observation Plane confirms ZERO Structural-Zero leaks across the entire E2E run!
    const leakAudit = observationPlane.detectStructuralZeroLeaks()
    expect(leakAudit.healthy).toBe(true)
    expect(leakAudit.leakCount).toBe(0)
    expect(leakAudit.totalObserved).toBeGreaterThanOrEqual(6)
    const observedLayers = new Set(observationPlane.snapshot().map((e) => e.passLayer))
    expect(observedLayers.has('edge_guard')).toBe(true)
    expect(observedLayers.has('pass1_bitmap')).toBe(true)
    expect(observedLayers.has('pass1_matrix')).toBe(true)
    expect(observedLayers.has('pass2_unregistered')).toBe(true)
    expect(observedLayers.has('pass2_delegated')).toBe(true)
    expect(AOP_ORDER.OBSERVE).toBe(12)
    expect(AOP_ORDER.EDGE_GUARD).toBe(15)
    expect(AOP_ORDER.PASS1_MATRIX).toBe(22)
    expect(AOP_ORDER.PASS2_INSTANCE).toBe(25)
  })

  it('7. manages Multi-Tier Layered Bitmaps (Cold baseline + Warm overlay/ceiling + Hot revocation) with independent epochs, partial refresh, substitution defense, and AOP weaving', async () => {
    // 7a. Bitwise primitives: bitMaskAndNot & bitMaskNot tail masking
    const a = buildBitMask(10, [0, 2, 5, 9])
    const b = buildBitMask(10, [2, 9])
    const diff = bitMaskAndNot(a, b)
    expect(hasBit(diff, 0)).toBe(true)
    expect(hasBit(diff, 2)).toBe(false)
    expect(hasBit(diff, 5)).toBe(true)
    expect(hasBit(diff, 9)).toBe(false)
    const inv = bitMaskNot(a, 10)
    expect(popcountBitMask(inv)).toBe(6) // 10 - 4 = 6, tail bits 10..15 stay 0
    expect(hasBit(inv, 10)).toBe(false)
    expect(hasBit(inv, 15)).toBe(false)

    // 7b. 4-tier volatility setup: Cold baseline (6h), Warm overlay (5m), Warm ceiling (5m), Hot revocation (30s)
    let fakeNow = Date.parse('2026-12-11T00:00:00.000Z')
    const HOT_SECRET = 'hot-revocation-secret-v1-32-bytes-min!!'
    const index = new ScopedDisjointPermissionIndex({
      serviceId: 'layered-svc',
      schemaVersion: 'layered-v1',
      surfaces: ['api', 'mcp'],
      resources: [
        { resourceType: 'document', actions: ['read', 'write', 'delete', 'export'] },
        { resourceType: 'tool', actions: ['list', 'call'] },
      ],
    })

    const tiers = createStandardBitmapTiers({
      baselineTtlMs: 6 * 60 * 60 * 1000,
      overlayTtlMs: 5 * 60 * 1000,
      ceilingTtlMs: 5 * 60 * 1000,
      revocationTtlMs: 30_000,
      revocationSecret: HOT_SECRET,
    })

    const manager = new LayeredBitmapManager({
      index,
      tiers,
      defaultSecret: BITMAP_SECRET_V1,
      defaultPreviousSecrets: [BITMAP_SECRET_V2],
      now: () => fakeNow,
    })

    // Issue Cold baseline (read + write), Warm overlay (+delete +export), Warm ceiling (read + write + delete — caps export!), Hot revocation (empty initially)
    const coldBaseline = await manager.issueTierBitmap({
      tierId: 'baseline',
      org: 'org-acme',
      grants: [
        { surface: 'api', resourceType: 'document', action: 'read' },
        { surface: 'api', resourceType: 'document', action: 'write' },
        { surface: 'mcp', resourceType: 'tool', action: 'list' },
      ],
    })
    const warmOverlay = await manager.issueTierBitmap({
      tierId: 'overlay',
      org: 'org-acme',
      grants: [
        { surface: 'api', resourceType: 'document', action: 'delete' },
        { surface: 'api', resourceType: 'document', action: 'export' },
      ],
    })
    const warmCeiling = await manager.issueTierBitmap({
      tierId: 'ceiling',
      org: 'org-acme',
      grants: [
        { surface: 'api', resourceType: 'document', action: 'read' },
        { surface: 'api', resourceType: 'document', action: 'write' },
        { surface: 'api', resourceType: 'document', action: 'delete' },
        { surface: 'mcp', resourceType: 'tool', action: 'list' },
      ],
    })
    const hotRevocationEmpty = await manager.issueTierBitmap({
      tierId: 'revocation',
      org: 'org-acme',
      grants: [],
    })

    expect(coldBaseline.prefix).toBe(tieredShardPrefix(index.shardPrefix('org-acme'), 'baseline'))
    expect(hotRevocationEmpty.prefix).toBe(
      tieredShardPrefix(index.shardPrefix('org-acme'), 'revocation'),
    )

    let bundle: LayeredBitmapBundle = {
      subjectId: 'user:alice',
      org: 'org-acme',
      layers: {
        baseline: coldBaseline,
        overlay: warmOverlay,
        ceiling: warmCeiling,
        revocation: hotRevocationEmpty,
      },
    }

    // First check misses cache; second check hits bounded O(1) verified-composition cache
    const read1 = await manager.checkLayeredPermission({
      bundle,
      query: { surface: 'api', resourceType: 'document', action: 'read' },
    })
    expect(read1.allowed && read1.fromCache === false).toBe(true)

    const del1 = await manager.checkLayeredPermission({
      bundle,
      query: { surface: 'api', resourceType: 'document', action: 'delete' },
    })
    expect(del1.allowed && del1.fromCache === true).toBe(true)

    // Export was granted by overlay, NOT in ceiling -> exact causal code BITMAP_DENIED_BY_CEILING
    const exportRes = await manager.checkLayeredPermission({
      bundle,
      query: { surface: 'api', resourceType: 'document', action: 'export' },
    })
    expect(exportRes.allowed === false && exportRes.code === 'BITMAP_DENIED_BY_CEILING').toBe(true)

    // Tool call not granted by baseline or overlay -> BITMAP_PERMISSION_DENIED
    const toolCallRes = await manager.checkLayeredPermission({
      bundle,
      query: { surface: 'mcp', resourceType: 'tool', action: 'call' },
    })
    expect(toolCallRes.allowed === false && toolCallRes.code === 'BITMAP_PERMISSION_DENIED').toBe(
      true,
    )

    // Undeclared operation -> STRUCTURAL_ZERO
    const szRes = await manager.checkLayeredPermission({
      bundle,
      query: { surface: 'api', resourceType: 'document', action: 'call' },
    })
    expect(szRes.allowed === false && szRes.code === 'STRUCTURAL_ZERO').toBe(true)

    // 7c. Cross-tier substitution attack blocked: replaying valid overlay bitmap in baseline slot
    const substitutedBundle = manager.patchBundleLayer(bundle, 'baseline', warmOverlay)
    const subRes = await manager.checkLayeredPermission({
      bundle: substitutedBundle,
      query: { surface: 'api', resourceType: 'document', action: 'delete' },
    })
    expect(subRes.allowed === false && subRes.code === 'SHARD_SCOPE_MISMATCH').toBe(true)

    // 7d. Proactive selective refresh planning: advance clock 25s (Hot revocation expires in 5s <= 6s lead window; Cold baseline has 5h59m left!)
    fakeNow += 25_000
    const planAt25s = manager.planRefresh(bundle)
    expect(planAt25s.healthy).toBe(true)
    expect(planAt25s.needsRefresh).toBe(true)
    expect(planAt25s.tiersToRefresh).toEqual(['revocation']) // ONLY hot revocation needs refresh!
    expect(planAt25s.statuses.find((s) => s.tierId === 'baseline')?.state).toBe('fresh')

    // 7e. Instant Hot Kill-Switch WITHOUT touching Cold baseline or Warm overlay!
    const nextHotEpoch = manager.bumpTierEpoch('revocation')
    expect(nextHotEpoch).toBe(2)
    expect(manager.getTierEpoch('baseline')).toBe(1) // Cold epoch untouched!
    expect(manager.getTierEpoch('overlay')).toBe(1)

    // Stale hot revocation rejected with 401 BITMAP_TIER_STALE_EPOCH (tierId = 'revocation')
    const staleHotRes = await manager.checkLayeredPermission({
      bundle,
      query: { surface: 'api', resourceType: 'document', action: 'write' },
    })
    expect(
      staleHotRes.allowed === false &&
        staleHotRes.code === 'BITMAP_TIER_STALE_EPOCH' &&
        staleHotRes.tierId === 'revocation' &&
        staleHotRes.httpStatus === 401,
    ).toBe(true)

    // Re-issue ONLY hot revocation (denying document.write) & patch bundle — Cold baseline reused as-is!
    const hotRevokeWrite = await manager.issueTierBitmap({
      tierId: 'revocation',
      org: 'org-acme',
      grants: [{ surface: 'api', resourceType: 'document', action: 'write' }],
    })
    bundle = manager.patchBundleLayer(bundle, 'revocation', hotRevokeWrite)

    const writeBlocked = await manager.checkLayeredPermission({
      bundle,
      query: { surface: 'api', resourceType: 'document', action: 'write' },
    })
    expect(
      writeBlocked.allowed === false && writeBlocked.code === 'BITMAP_DENIED_BY_REVOCATION',
    ).toBe(true)

    // Meanwhile document.read from untouched Cold baseline STILL succeeds!
    const readStillOk = await manager.checkLayeredPermission({
      bundle,
      query: { surface: 'api', resourceType: 'document', action: 'read' },
    })
    expect(readStillOk.allowed).toBe(true)

    // 7f. Strict mode (revocationRequired: true): missing Hot revocation feed fails closed with HTTP 503
    const strictManager = new LayeredBitmapManager({
      index,
      tiers: createStandardBitmapTiers({ revocationRequired: true }),
      defaultSecret: BITMAP_SECRET_V1,
      now: () => fakeNow,
    })
    const bundleWithoutHot = strictManager.patchBundleLayer(bundle, 'revocation', undefined)
    const missingHot = await strictManager.checkLayeredPermission({
      bundle: bundleWithoutHot,
      query: { surface: 'api', resourceType: 'document', action: 'read' },
    })
    expect(
      missingHot.allowed === false &&
        missingHot.code === 'BITMAP_TIER_MISSING' &&
        missingHot.tierId === 'revocation' &&
        missingHot.httpStatus === 503,
    ).toBe(true)

    // 7g. End-to-end createAuthGateway weaving with createLayeredCoordBitmapAspect + #20 Observation Plane
    const engine = createAuthEngine({
      signingKeys: { k1: 'layered-gateway-secret-32-bytes-minimum!' },
      now: () => fakeNow,
    })
    const aliceToken = await engine.issueToken({
      sub: 'user:alice',
      roles: ['editor'],
      scopes: ['studio:read', 'studio:execute'],
      surfaces: ['studio'],
      ttlSec: 600,
    })
    const obsPlane = new AuthzObservationPlane()
    let activeBundle = bundle

    const gw = createAuthGateway({
      engine,
      now: () => fakeNow,
      observationPlane: obsPlane,
      aspects: [
        createLayeredCoordBitmapAspect({
          manager,
          now: () => fakeNow,
          resolveBundle: () => activeBundle,
          resolveQuery: (jp) => ({
            org: 'org-acme',
            surface: 'api',
            resourceType: 'document',
            action: jp.input.method === 'POST' ? 'write' : 'read',
          }),
        }),
      ],
      routes: [
        {
          id: 'docs',
          pathPrefix: '/docs',
          surface: 'studio',
          handler: () =>
            new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        },
      ],
    })

    // GET /docs (read) -> 200 OK
    const rOk = await gw.fetch(
      new Request('https://gw.local/docs', { headers: { authorization: `Bearer ${aliceToken}` } }),
    )
    expect(rOk.status).toBe(200)

    // POST /docs (write revoked by hot tier) -> 403 BITMAP_DENIED_BY_REVOCATION
    const rRevoked = await gw.fetch(
      new Request('https://gw.local/docs', {
        method: 'POST',
        headers: { authorization: `Bearer ${aliceToken}` },
      }),
    )
    expect(rRevoked.status).toBe(403)
    expect(((await rRevoked.json()) as { error: string }).error).toBe('BITMAP_DENIED_BY_REVOCATION')

    // Bump hot epoch -> gateway responds 401 with tierId='revocation' so client refreshes ONLY hot tier
    manager.bumpTierEpoch('revocation')
    const rStale = await gw.fetch(
      new Request('https://gw.local/docs', { headers: { authorization: `Bearer ${aliceToken}` } }),
    )
    expect(rStale.status).toBe(401)
    const staleBody = (await rStale.json()) as { error: string; tierId?: string }
    expect(staleBody.error).toBe('BITMAP_TIER_STALE_EPOCH')
    expect(staleBody.tierId).toBe('revocation')

    // Refresh ONLY hot revocation -> 200 OK immediately while Cold baseline stayed untouched
    activeBundle = manager.patchBundleLayer(
      activeBundle,
      'revocation',
      await manager.issueTierBitmap({ tierId: 'revocation', org: 'org-acme', grants: [] }),
    )
    const rRecovered = await gw.fetch(
      new Request('https://gw.local/docs', { headers: { authorization: `Bearer ${aliceToken}` } }),
    )
    expect(rRecovered.status).toBe(200)

    // #20 Structural-Zero audit: 0 ReBAC leaks across all 4 gateway requests
    const audit = obsPlane.detectStructuralZeroLeaks()
    expect(audit.healthy).toBe(true)
    expect(audit.leakCount).toBe(0)
    expect(audit.totalObserved).toBe(4)
  })

  it('8. handles 1-second Ephemeral leases, exact wall-clock expiresAtMs deadlines, proactive refresh, and 50-way single-flight coalescing while keeping Cold baseline untouched', async () => {
    let fakeNow = Date.parse('2026-12-11T12:00:00.000Z')
    const index = new ScopedDisjointPermissionIndex({
      serviceId: 'realtime-svc',
      schemaVersion: 'rt-v1',
      surfaces: ['api'],
      resources: [{ resourceType: 'slot', actions: ['read', 'execute'] }],
    })

    const tiers = createStandardBitmapTiers({
      baselineTtlMs: 6 * 60 * 60 * 1000, // Cold 6h
      ephemeralLease: true,
      ephemeralTtlMs: 1_000, // Ephemeral 1 second!
      ephemeralEffect: 'ceiling',
      ephemeralRequired: true,
    })
    expect(tiers.find((t) => t.id === 'lease')?.volatility).toBe('ephemeral')

    const manager = new LayeredBitmapManager({
      index,
      tiers,
      defaultSecret: BITMAP_SECRET_V1,
      now: () => fakeNow,
    })

    // 8a. Exact wall-clock deadline (`expiresAtMs`) fails closed if already past, and expires at exact ms
    await expect(
      manager.issueTierBitmap({
        tierId: 'lease',
        org: 'org-rt',
        expiresAtMs: fakeNow,
        grants: [{ surface: 'api', resourceType: 'slot', action: 'execute' }],
      }),
    ).rejects.toThrow(/future/)

    const coldBaseline = await manager.issueTierBitmap({
      tierId: 'baseline',
      org: 'org-rt',
      grants: [
        { surface: 'api', resourceType: 'slot', action: 'read' },
        { surface: 'api', resourceType: 'slot', action: 'execute' },
      ],
    })
    const exactDeadlineMs = fakeNow + 1_000 // exact 1.000s wall-clock cutoff
    const initialLease = await manager.issueTierBitmap({
      tierId: 'lease',
      org: 'org-rt',
      expiresAtMs: exactDeadlineMs,
      grants: [
        { surface: 'api', resourceType: 'slot', action: 'read' },
        { surface: 'api', resourceType: 'slot', action: 'execute' },
      ],
    })
    expect(initialLease.expiresAt).toBe(new Date(exactDeadlineMs).toISOString())

    let storedBundle: LayeredBitmapBundle = {
      subjectId: 'agent:runner-1',
      org: 'org-rt',
      layers: {
        baseline: coldBaseline,
        lease: initialLease,
      },
    }

    // At t = +999ms (1ms before exact cutoff): STILL allowed!
    fakeNow = exactDeadlineMs - 1
    const at999 = await manager.checkLayeredPermission({
      bundle: storedBundle,
      query: { surface: 'api', resourceType: 'slot', action: 'execute' },
    })
    expect(at999.allowed).toBe(true)

    // At t = +1000ms (exact cutoff): IMMEDIATELY expired!
    fakeNow = exactDeadlineMs
    const at1000 = await manager.checkLayeredPermission({
      bundle: storedBundle,
      query: { surface: 'api', resourceType: 'slot', action: 'execute' },
    })
    expect(
      at1000.allowed === false &&
        at1000.code === 'BITMAP_EXPIRED' &&
        at1000.tierId === 'lease' &&
        at1000.httpStatus === 401,
    ).toBe(true)

    // 8b. 50-way concurrent Single-Flight Coalescing on expired 1s lease:
    // ONLY 1 fetch for 'lease', ZERO fetches for Cold 'baseline'!
    const fetchCounts: Record<string, number> = {}
    let leaseFetcherShouldFail = false

    const engine = createAuthEngine({
      signingKeys: { k1: 'ephemeral-gateway-secret-32-bytes-min!' },
      now: () => fakeNow,
    })
    const runnerToken = await engine.issueToken({
      sub: 'agent:runner-1',
      scopes: ['studio:execute'],
      surfaces: ['studio'],
      ttlSec: 3600,
    })

    const gw = createAuthGateway({
      engine,
      now: () => fakeNow,
      aspects: [
        createLayeredCoordBitmapAspect({
          manager,
          now: () => fakeNow,
          resolveBundle: () => storedBundle,
          fetchTier: async (ctx) => {
            fetchCounts[ctx.tierId] = (fetchCounts[ctx.tierId] ?? 0) + 1
            // Simulate async control-plane latency so all 50 requests overlap in-flight
            await new Promise((r) => setTimeout(r, 15))
            if (leaseFetcherShouldFail) {
              throw new Error('control-plane-temporarily-unreachable')
            }
            return manager.issueTierBitmap({
              tierId: ctx.tierId,
              org: ctx.org,
              ttlMs: 1_000,
              now: fakeNow,
              grants: [
                { surface: 'api', resourceType: 'slot', action: 'read' },
                { surface: 'api', resourceType: 'slot', action: 'execute' },
              ],
            })
          },
          onBundleUpdated: (_jp, nextBundle) => {
            storedBundle = nextBundle
          },
          resolveQuery: () => ({
            org: 'org-rt',
            surface: 'api',
            resourceType: 'slot',
            action: 'execute',
          }),
        }),
      ],
      routes: [
        {
          id: 'exec-slot',
          pathPrefix: '/slot',
          surface: 'studio',
          handler: () =>
            new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        },
      ],
    })

    // Fire 50 concurrent requests right at expiry (t = 1000ms)
    const burst = await Promise.all(
      Array.from({ length: 50 }, () =>
        gw.fetch(
          new Request('https://gw.local/slot', {
            headers: { authorization: `Bearer ${runnerToken}` },
          }),
        ),
      ),
    )
    expect(burst.every((r) => r.status === 200)).toBe(true)
    expect(fetchCounts.lease).toBe(1) // 50 concurrent requests -> EXACTLY 1 single-flight fetch!
    expect(fetchCounts.baseline).toBeUndefined() // Cold 6h baseline NEVER refetched!

    // 8c. Proactive non-blocking background refresh at t = +800ms (200ms left <= 250ms refreshAheadMs):
    fakeNow += 800
    const beforeProactiveExp = storedBundle.layers.lease!.expiresAt
    const proactiveRes = await gw.fetch(
      new Request('https://gw.local/slot', {
        headers: { authorization: `Bearer ${runnerToken}` },
      }),
    )
    expect(proactiveRes.status).toBe(200)
    // Wait for background proactive refresh to settle
    await new Promise((r) => setTimeout(r, 40))
    expect(fetchCounts.lease).toBe(2) // Proactively refreshed in background!
    expect(fetchCounts.baseline).toBeUndefined()
    expect(Date.parse(storedBundle.layers.lease!.expiresAt)).toBeGreaterThan(
      Date.parse(beforeProactiveExp),
    )

    // 8d. Strict Fail-Closed when 1s ephemeral lease expires AND control plane is unreachable (graceWindowMs = 0)
    fakeNow += 1_500 // beyond the newly refreshed 1s lease
    leaseFetcherShouldFail = true
    const failedRefreshRes = await gw.fetch(
      new Request('https://gw.local/slot', {
        headers: { authorization: `Bearer ${runnerToken}` },
      }),
    )
    expect(failedRefreshRes.status).toBe(401)
    const failBody = (await failedRefreshRes.json()) as { error: string; tierId?: string }
    expect(failBody.error).toBe('BITMAP_EXPIRED')
    expect(failBody.tierId).toBe('lease')

    // 8e. Opt-in bounded graceWindowMs works ONLY for tiers explicitly configured with grace > 0
    const graceManager = new LayeredBitmapManager({
      index,
      tiers: [
        {
          id: 'baseline',
          volatility: 'cold',
          effect: 'allow',
          ttlMs: 1_000,
          graceWindowMs: 5_000, // bounded 5s SWR grace during upstream outage
          required: true,
        },
      ],
      defaultSecret: BITMAP_SECRET_V1,
      now: () => fakeNow,
    })
    const graceBase = await graceManager.issueTierBitmap({
      tierId: 'baseline',
      org: 'org-rt',
      grants: [{ surface: 'api', resourceType: 'slot', action: 'read' }],
    })
    const graceBundle: LayeredBitmapBundle = { org: 'org-rt', layers: { baseline: graceBase } }
    fakeNow += 2_000 // expired by 1s, still within 5s graceWindowMs
    const resolvedGrace = await graceManager.resolveBundleWithRefresh(graceBundle, async () => {
      throw new Error('upstream-down')
    })
    expect(resolvedGrace.graceFallbackTiers).toEqual(['baseline'])
    const withinGrace = await graceManager.checkLayeredPermission({
      bundle: resolvedGrace.bundle,
      query: { surface: 'api', resourceType: 'slot', action: 'read' },
      graceFallbackTiers: resolvedGrace.graceFallbackTiers,
    })
    expect(withinGrace.allowed).toBe(true)

    // Beyond graceWindowMs (+6s after expiry > 5s grace) -> Fails Closed!
    fakeNow += 5_000
    const resolvedPastGrace = await graceManager.resolveBundleWithRefresh(graceBundle, async () => {
      throw new Error('upstream-down')
    })
    expect(resolvedPastGrace.graceFallbackTiers).toEqual([])
    const pastGrace = await graceManager.checkLayeredPermission({
      bundle: resolvedPastGrace.bundle,
      query: { surface: 'api', resourceType: 'slot', action: 'read' },
    })
    expect(pastGrace.allowed === false && pastGrace.code === 'BITMAP_EXPIRED').toBe(true)
  })
})
