import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AOP_ORDER,
  AuthzObservationPlane,
  DisjointUnionIndex,
  InMemoryResourceLifecycleStore,
  InvalidLifecycleTransitionError,
  MatrixPermissionError,
  PermissionMatrixAuthority,
  ScopedDisjointPermissionIndex,
  WeightedIndex,
  buildBitMask,
  canonicalLifecycleResourceKey,
  compileMatrixDenyIndex,
  computeMatrixEtag,
  createAuthEngine,
  createAuthGateway,
  createCoordBitmapAspect,
  createEdgeAuthzGuard,
  createMatrixPermissionAspect,
  createPartialBinder,
  createPass2LifecycleAspect,
  evaluateLifecyclePass2,
  getJoinPointPrincipal,
  hasBit,
  isDeniedByMatrixIndex,
  issueVersionedBitmap,
  popcountBitMask,
  previewMatrixDiff,
  signPermissionMatrix,
  verifyPermissionMatrix,
  verifyVersionedBitmap,
  type GatewayAspect,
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
})
