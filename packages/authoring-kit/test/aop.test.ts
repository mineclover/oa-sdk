import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AOP_ORDER,
  type AopAspect,
  AopRateLimitError,
  type AopTelemetryAuditEvent,
  AopTimeoutError,
  composeAspects,
  createAspectWeaver,
  createSecurityHeadersAspect,
  createSlidingWindowRateLimitAspect,
  createTelemetryAuditAspect,
  createTimeoutAspect,
  matchesPointcut,
  SlidingWindowRateLimiter,
  weaveFetchHandler,
  weaveFunction,
  weaveObject,
} from '@oa-sdk/auth-gateway/aop'
import {
  type AuthAopAuditRecord,
  AuthError,
  createAuthAspect,
  createAuthAuditAspect,
  createAuthEngine,
  createAuthGateway,
  createMcpAuthAspect,
  decodeBase64Url,
  getJoinPointAttenuatedToken,
  getJoinPointPrincipal,
  issueSignedAuthToken,
  verifySignedAuthToken,
  weaveMcpToolHandler,
  type GatewayAspect,
} from '@oa-sdk/auth-gateway'
import { executeAuthenticatedCliJsonTransport } from '../src/auth/cli.js'
import { createAuthenticatedFilesystem } from '../src/auth/filesystem.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('AOP Kernel & Authoring-Kit FS/CLI Weaving (@oa-sdk/auth-gateway + authoring-kit)', () => {
  it('1. verifies built @oa-sdk/auth-gateway/aop bundle is pure Web Standard (zero node:* imports, zero Buffer)', () => {
    const aopBundlePath = resolve(process.cwd(), '../auth-gateway/dist/aop/index.js')
    expect(existsSync(aopBundlePath)).toBe(true)
    const content = readFileSync(aopBundlePath, 'utf8')
    expect(content).not.toMatch(/from\s+["']node:/)
    expect(content).not.toMatch(/\bBuffer\./)
    expect(content).not.toMatch(/require\(["']node:/)
  })

  it('2. executes advice in deterministic onion order and enforces fail-closed vs failOpen semantics', async () => {
    const trace: string[] = []
    const aspects: AopAspect<string, string>[] = [
      {
        id: 'inner',
        order: 20,
        before: () => {
          trace.push('inner:before')
        },
        around: async (_jp, proceed) => {
          trace.push('inner:around:enter')
          const res = await proceed()
          trace.push('inner:around:exit')
          return `${res}:inner`
        },
        afterReturning: (_jp, res) => {
          trace.push(`inner:afterReturning:${res}`)
        },
        afterFinally: (_jp, out) => {
          trace.push(`inner:afterFinally:${out.ok}`)
        },
      },
      {
        id: 'outer',
        order: 10,
        before: () => {
          trace.push('outer:before')
        },
        around: async (_jp, proceed) => {
          trace.push('outer:around:enter')
          const res = await proceed()
          trace.push('outer:around:exit')
          return `${res}:outer`
        },
        afterReturning: (_jp, res) => {
          trace.push(`outer:afterReturning:${res}`)
        },
        afterFinally: (_jp, out) => {
          trace.push(`outer:afterFinally:${out.ok}`)
        },
      },
    ]

    const weaver = createAspectWeaver(aspects)
    expect(weaver.listAspects().map((a) => `${a.id}@${a.order}`)).toEqual(['outer@10', 'inner@20'])

    const result = await weaver.invoke(
      { surface: 'gateway', operation: 'demo', input: 'payload', meta: {} },
      async () => {
        trace.push('target')
        return 'ok'
      },
    )
    expect(result).toBe('ok:inner:outer')
    expect(trace).toEqual([
      'outer:before',
      'outer:around:enter',
      'inner:before',
      'inner:around:enter',
      'target',
      'inner:around:exit',
      'inner:afterReturning:ok:inner',
      'inner:afterFinally:true',
      'outer:around:exit',
      'outer:afterReturning:ok:inner:outer',
      'outer:afterFinally:true',
    ])

    // Default fail-closed: throwing in `before` blocks target execution
    let targetRan = false
    const failClosedWeaver = createAspectWeaver([
      {
        id: 'guard',
        order: 10,
        before: () => {
          throw new Error('BLOCKED_BY_ASPECT')
        },
      },
    ])
    await expect(
      failClosedWeaver.invoke({ surface: 'cli', operation: 'exec', input: null, meta: {} }, () => {
        targetRan = true
        return 'nope'
      }),
    ).rejects.toThrow('BLOCKED_BY_ASPECT')
    expect(targetRan).toBe(false)

    // Explicit failOpen: telemetry failure must NOT block business logic, but target error still propagates
    const failOpenErrors: string[] = []
    const failOpenWeaver = createAspectWeaver(
      [
        {
          id: 'broken-telemetry',
          order: 60,
          failOpen: true,
          before: () => {
            throw new Error('SINK_DOWN')
          },
          afterReturning: () => {
            throw new Error('SINK_DOWN_AFTER')
          },
        },
      ],
      {
        onFailOpenError: (id, err) =>
          failOpenErrors.push(`${id}:${err instanceof Error ? err.message : String(err)}`),
      },
    )
    const okVal = await failOpenWeaver.invoke(
      { surface: 'mcp', operation: 'tools/call', input: null, meta: {} },
      () => 'business-ok',
    )
    expect(okVal).toBe('business-ok')
    expect(failOpenErrors).toEqual([
      'broken-telemetry:SINK_DOWN',
      'broken-telemetry:SINK_DOWN_AFTER',
    ])
  })

  it('3. matches Pointcuts accurately and weaves functions, objects, fetch handlers, and MCP tools', async () => {
    const jp = {
      traceId: 't-1',
      surface: 'filesystem' as const,
      operation: 'fs:write',
      resource: 'docs/spec.md',
      routeId: 'fs-route',
      tenant: 'tenant-a',
      input: null,
      meta: {},
      attributes: {},
      startedAtMs: Date.now(),
    }

    expect(
      matchesPointcut(
        {
          surfaces: ['filesystem'],
          operations: ['fs:*'],
          resources: ['docs/**'],
          tenants: ['tenant-a'],
        },
        jp,
      ),
    ).toBe(true)
    expect(matchesPointcut({ excludeOperations: ['fs:write'] }, jp)).toBe(false)
    expect(matchesPointcut({ surfaces: ['mcp'] }, jp)).toBe(false)
    expect(matchesPointcut({ resources: ['secrets/**'] }, jp)).toBe(false)

    // weaveFunction + createTimeoutAspect
    const slowFn = weaveFunction(
      async (ms: number) => {
        await new Promise((r) => setTimeout(r, ms))
        return 'done'
      },
      {
        surface: 'cli',
        operation: 'sleep',
        aspects: [createTimeoutAspect({ timeoutMs: 30 })],
      },
    )
    await expect(slowFn(5)).resolves.toBe('done')
    await expect(slowFn(150)).rejects.toBeInstanceOf(AopTimeoutError)

    // weaveObject preserves `this` binding and applies pointcut-scoped telemetry
    const objEvents: AopTelemetryAuditEvent[] = []
    const service = {
      prefix: 'svc',
      readDoc(name: string) {
        return `${this.prefix}:read:${name}`
      },
      writeDoc(name: string) {
        return `${this.prefix}:write:${name}`
      },
    }
    const wovenService = weaveObject(service, {
      surface: 'filesystem',
      operationPrefix: 'doc.',
      aspects: [
        createTelemetryAuditAspect({
          sink: (e) => {
            objEvents.push(e)
          },
          pointcut: { operations: ['doc.writeDoc'] },
        }),
      ],
    })
    expect(await wovenService.readDoc('a.md')).toBe('svc:read:a.md')
    expect(await wovenService.writeDoc('b.md')).toBe('svc:write:b.md')
    expect(objEvents).toHaveLength(1)
    expect(objEvents[0]?.operation).toBe('doc.writeDoc')

    // weaveFetchHandler with createSecurityHeadersAspect
    const fetchHandler = weaveFetchHandler(
      async (_req, joinPoint) =>
        new Response(JSON.stringify({ traceId: joinPoint.traceId, tenant: joinPoint.tenant }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      {
        surface: 'studio',
        routeId: 'custom-studio',
        aspects: [createSecurityHeadersAspect({ traceIdHeader: 'x-trace-id' })],
      },
    )
    const fetchRes = await fetchHandler(
      new Request('http://127.0.0.1/api/custom', { headers: { 'x-tenant-id': 't-42' } }),
    )
    expect(fetchRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(fetchRes.headers.get('x-oa-gateway-route')).toBe('custom-studio')
    expect(fetchRes.headers.get('x-trace-id')).toBeTruthy()
    const fetchBody = (await fetchRes.json()) as { traceId: string; tenant: string }
    expect(fetchBody.tenant).toBe('t-42')
  })

  it('4. weaves shared Auth, RateLimit, and Audit Aspects cleanly across MCP, Filesystem, CLI, and Gateway', async () => {
    const secret = 'aop-shared-hmac-secret-32-bytes-minimum!'
    const engine = createAuthEngine({
      signingKeys: { k1: secret },
      issuer: 'oa-aop-test',
    })

    const mcpToken = await engine.issueToken({
      sub: 'agent:aop-tester',
      scopes: [
        'mcp:connect',
        'mcp:tools:call:inspect_spec',
        'fs:read',
        'fs:write',
        'cli:exec:echo-json',
      ],
      surfaces: ['mcp', 'filesystem', 'cli', 'gateway'],
      filesystem: { allowPaths: ['docs/**'] },
      cli: { allowBinaries: ['echo-json'], operations: ['exec'] },
      mcp: { allowTools: ['inspect_spec'], operations: ['tools-call'] },
      ttlSec: 300,
    })

    // Shared telemetry sink observing ALL 4 surfaces through the same AOP primitive!
    const allTelemetry: AopTelemetryAuditEvent[] = []
    const sharedAuditAspect = createTelemetryAuditAspect({
      id: 'shared:telemetry',
      sink: (e) => {
        allTelemetry.push(e)
      },
    })

    // 4a. MCP tool handler woven via weaveMcpToolHandler (strips _meta.authorization!)
    let receivedRawKeys: string[] = []
    const inspectTool = weaveMcpToolHandler<{ target: string; _meta?: unknown }, { ok: true; by: string }>(
      'inspect_spec',
      async (sanitizedArgs, ctx) => {
        receivedRawKeys = Object.keys(sanitizedArgs)
        return { ok: true, by: ctx.principal.id }
      },
      {
        engine,
        rateLimit: { maxRequests: 2, windowMs: 60_000 },
        telemetrySink: (e) => {
          allTelemetry.push(e)
        },
      },
    )

    // Unauthenticated rejected fail-closed
    await expect(inspectTool({ target: 'spec.md' })).rejects.toBeInstanceOf(AuthError)
    // Authenticated via _meta.authorization succeeds and strips _meta
    const mcpRes = await inspectTool({
      target: 'spec.md',
      _meta: { authorization: `Bearer ${mcpToken}` },
    })
    expect(mcpRes).toEqual({ ok: true, by: 'agent:aop-tester' })
    expect(receivedRawKeys).toEqual(['target'])

    // 4b. MCP JSON-RPC dispatcher via createMcpAuthAspect + createAuthAuditAspect
    const authAuditRecords: AuthAopAuditRecord[] = []
    const mcpWeaver = createAspectWeaver([
      createMcpAuthAspect({ engine, serverId: 'agent-catalog' }),
      createAuthAuditAspect({
        sink: (r) => {
          authAuditRecords.push(r)
        },
      }),
    ])
    const rpcOut = await mcpWeaver.invoke(
      {
        surface: 'mcp',
        operation: 'tools/call',
        input: {
          method: 'tools/call',
          params: {
            name: 'inspect_spec',
            arguments: { id: 1 },
            _meta: { authorization: `Bearer ${mcpToken}` },
          },
        },
        meta: {},
      },
      (jp) => ({
        principalId: jp.principalId,
        hasMeta: '_meta' in (jp.input.params as Record<string, unknown>),
      }),
    )
    expect(rpcOut).toEqual({ principalId: 'agent:aop-tester', hasMeta: false })
    expect(authAuditRecords).toHaveLength(1)
    expect(authAuditRecords[0]?.outcome).toBe('ok')
    expect(authAuditRecords[0]?.principalId).toBe('agent:aop-tester')

    // 4c. Authenticated Filesystem woven with shared telemetry + per-principal rate limit
    const fsRoot = makeTempDir('aop-fs')
    mkdirSync(join(fsRoot, 'docs'), { recursive: true })
    writeFileSync(join(fsRoot, 'docs/hello.md'), '# AOP\n', 'utf8')
    const sharedLimiter = new SlidingWindowRateLimiter(1, 60_000)
    const authFs = createAuthenticatedFilesystem({
      rootDir: fsRoot,
      engine,
      aspects: [
        sharedAuditAspect,
        createSlidingWindowRateLimitAspect({
          id: 'fs:rate-limit',
          maxRequests: 1,
          windowMs: 60_000,
          limiter: sharedLimiter,
        }),
      ],
    })
    const cred = { scheme: 'bearer' as const, token: mcpToken }
    expect(await authFs.readTextFile('docs/hello.md', { credential: cred })).toBe('# AOP\n')
    await expect(authFs.readTextFile('docs/hello.md', { credential: cred })).rejects.toBeInstanceOf(
      AopRateLimitError,
    )

    // 4d. Authenticated CLI woven with shared telemetry aspect
    const cliDir = makeTempDir('aop-cli')
    const fakeCli = join(cliDir, 'echo-json.mjs')
    writeFileSync(fakeCli, `console.log(JSON.stringify({ ok: true, from: 'aop-cli' }))\n`, 'utf8')
    const cliRes = await executeAuthenticatedCliJsonTransport({
      engine,
      credential: cred,
      binary: 'echo-json',
      args: ['--check'],
      cwd: cliDir,
      customBinaries: { 'echo-json': fakeCli },
      attenuateChildToken: true,
      aspects: [sharedAuditAspect],
    })
    expect(cliRes.ok).toBe(true)
    expect(cliRes.principalId).toBe('agent:aop-tester')

    // 4e. Composable Gateway with pre-auth (order 5), post-auth (order 60), and per-route (order 90) Aspects
    const gwOrderLog: string[] = []
    const preAuthAspect: GatewayAspect = {
      id: 'custom:pre-auth',
      order: 5,
      before: (jp) => {
        gwOrderLog.push(`pre:${jp.routeId}`)
      },
    }
    const postAuthAspect: GatewayAspect = {
      id: 'custom:post-auth-observer',
      order: AOP_ORDER.AUDIT,
      afterReturning: (jp, res) => {
        const p = getJoinPointPrincipal(jp)
        const att = getJoinPointAttenuatedToken(jp)
        gwOrderLog.push(`post:${jp.routeId}:${p?.id ?? 'anon'}:att=${Boolean(att)}:${res.status}`)
      },
    }
    const routeOnlyAspect: GatewayAspect = {
      id: 'route:special-header',
      order: 90,
      around: async (_jp, proceed) => {
        const res = await proceed()
        const h = new Headers(res.headers)
        h.set('x-route-aspect', 'woven')
        return new Response(res.body, { status: res.status, headers: h })
      },
    }

    const gateway = createAuthGateway({
      engine,
      gatewayId: 'aop-gw',
      rateLimit: { maxRequests: 10, windowMs: 60_000 },
      aspects: composeAspects(preAuthAspect, postAuthAspect, sharedAuditAspect),
      routes: [
        {
          id: 'route-a',
          pathPrefix: '/a',
          surface: 'mcp',
          requiredScopes: ['mcp:connect'],
          attenuateDownstream: true,
          aspects: [routeOnlyAspect],
          handler: (_req, ctx) =>
            new Response(JSON.stringify({ ok: true, traceId: ctx.traceId }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        },
        {
          id: 'route-b',
          pathPrefix: '/b',
          surface: 'filesystem',
          requiredScopes: ['fs:read'],
          handler: () =>
            new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        },
      ],
    })

    // Introspect active AOP pipeline via gateway.aspects and /_gateway/health
    expect(gateway.aspects.map((a) => a.id)).toEqual([
      'custom:pre-auth',
      'gateway:security-headers',
      'gateway:auth',
      'gateway:rate-limit',
      'gateway:header-sanitization',
      'gateway:attenuation',
      'custom:post-auth-observer',
      'shared:telemetry',
    ])
    const healthRes = await gateway.fetch(new Request('http://127.0.0.1/_gateway/health'))
    const healthJson = (await healthRes.json()) as {
      ok: boolean
      aspects: Array<{ id: string; order: number }>
    }
    expect(healthJson.ok).toBe(true)
    expect(healthJson.aspects.some((a) => a.id === 'gateway:auth' && a.order === 20)).toBe(true)

    const resA = await gateway.fetch(
      new Request('http://127.0.0.1/a/test', {
        headers: { authorization: `Bearer ${mcpToken}` },
      }),
    )
    expect(resA.status).toBe(200)
    expect(resA.headers.get('x-route-aspect')).toBe('woven')
    expect(resA.headers.get('x-content-type-options')).toBe('nosniff')

    const resB = await gateway.fetch(
      new Request('http://127.0.0.1/b/test', {
        headers: { authorization: `Bearer ${mcpToken}` },
      }),
    )
    expect(resB.status).toBe(200)
    // Route-local aspect from route-a MUST NOT leak to route-b
    expect(resB.headers.get('x-route-aspect')).toBeNull()

    expect(gwOrderLog).toEqual([
      'pre:route-a',
      'post:route-a:agent:aop-tester:att=true:200',
      'pre:route-b',
      'post:route-b:agent:aop-tester:att=false:200',
    ])

    // Confirm all 4 surfaces emitted unified telemetry events with verified principalId!
    const observedSurfaces = new Set(allTelemetry.map((e) => e.surface))
    expect(observedSurfaces.has('mcp')).toBe(true)
    expect(observedSurfaces.has('filesystem')).toBe(true)
    expect(observedSurfaces.has('cli')).toBe(true)
  })

  it('5. enforces RFC 4648 §3.5 canonical base64url decoding (zero oa1 signature malleability)', async () => {
    // 1-byte value 'A' (0x41) -> canonical base64url is "QQ" (bits 0..3 of second char = 0).
    // "QR" differs only in the 4 unused trailing bits and MUST be rejected.
    expect(decodeBase64Url('QQ')).toEqual(new Uint8Array([0x41]))
    expect(decodeBase64Url('QR')).toBeNull()

    // 32-byte HMAC-SHA256 signature encodes to 43 chars (len % 4 === 3, 2 trailing unused bits).
    const secret = 'canonical-b64url-malleability-guard-secret!'
    const token = await issueSignedAuthToken(
      { sub: 'svc:strict', scopes: ['fs:read'], ttlSec: 60, nowSec: 1_700_000_000 },
      secret,
    )
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const lastChar = token.slice(-1)
    const lastIdx = alphabet.indexOf(lastChar)
    // Flip bit 0 (unused trailing bit!) -> MUST be rejected as INVALID_SIGNATURE!
    const malleableChar = alphabet[lastIdx ^ 1]!
    const malleableToken = `${token.slice(0, -1)}${malleableChar}`
    const verifyRes = await verifySignedAuthToken(malleableToken, {
      signingKeys: { k: secret },
      nowSec: 1_700_000_010,
    })
    expect(verifyRes.ok).toBe(false)
    expect(verifyRes.code).toBe('INVALID_SIGNATURE')

    // Standalone createAuthAspect rejects unauthenticated call cleanly with AuthError
    const engine = createAuthEngine({ signingKeys: { k: secret } })
    const guarded = weaveFunction(async (x: number) => x * 2, {
      surface: 'gateway',
      operation: 'double',
      aspects: [
        createAuthAspect({
          engine,
          extractCredential: () => null,
          buildAuthzRequest: () => ({
            surface: 'gateway',
            action: 'double',
            requiredScopes: ['gateway:double'],
          }),
        }),
      ],
    })
    await expect(guarded(21)).rejects.toBeInstanceOf(AuthError)
  })
})
