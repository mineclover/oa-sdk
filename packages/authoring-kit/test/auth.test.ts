import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AUTH_POLICY_FORMAT,
  AuthError,
  type AuthAuditEvent,
  type AuthPolicySpec,
  type AuthVerifier,
  authorizeCliInvocation,
  authorizeMcpJsonRpcRequest,
  buildAuthEngineFromPolicy,
  createAuthEngine,
  createAuthGateway,
  createAuthGatewayNodeServer,
  createGatewayHttpProxyHandler,
  extractCredentialFromHeaders,
  filterAuthorizedMcpTools,
  inspectSignedAuthToken,
  issueSignedAuthToken,
  validateAuthPolicySpec,
  verifySignedAuthToken,
} from '@oa-sdk/auth-gateway'
import {
  createAuthenticatedCliHttpHandler,
  executeAuthenticatedCliJsonTransport,
} from '../src/auth/cli.js'
import {
  createAuthenticatedFilesystem,
  createAuthenticatedFilesystemHttpHandler,
} from '../src/auth/filesystem.js'
import { executeStdioMcpTool, executeStreamableHttpMcpTool } from '../src/transports.js'
import {
  createSpecVaultHttpHandler,
  createSpecVaultNodeServer,
  initSpecVault,
  LocalSpecVaultStore,
} from '../src/vault/index.js'

const PKG_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(PKG_ROOT, '../..')
const CLI_DIST = join(PKG_ROOT, 'dist/cli/index.js')
const AUTH_EDGE_JS = join(REPO_ROOT, 'packages/auth-gateway/dist/edge/index.js')
const RUST_BIN = join(REPO_ROOT, 'crates/spec-vault-rs/target/debug/spec-vault')

const tempRoots: string[] = []
const closeHooks: Array<() => Promise<void> | void> = []
const childProcs: ChildProcess[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

async function stopProc(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  await new Promise<void>((res) => {
    const t = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // ignore
      }
    }, 3_000)
    proc.once('exit', () => {
      clearTimeout(t)
      res()
    })
    try {
      proc.kill('SIGTERM')
    } catch {
      clearTimeout(t)
      res()
    }
  })
}

afterEach(async () => {
  while (childProcs.length > 0) {
    await stopProc(childProcs.pop()!)
  }
  while (closeHooks.length > 0) {
    await Promise.resolve(closeHooks.pop()!()).catch(() => undefined)
  }
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

describe('Universal Multi-Surface Auth & Authoring-Kit FS/CLI/Vault Integration', () => {
  it('1. guarantees pure Web-Standard @oa-sdk/auth-gateway/edge bundle (zero node:*, zero Buffer)', () => {
    expect(existsSync(AUTH_EDGE_JS)).toBe(true)
    const bundle = readFileSync(AUTH_EDGE_JS, 'utf8')
    expect(bundle).not.toMatch(/from\s+["']node:/)
    expect(bundle).not.toMatch(/require\(["']node:/)
    expect(bundle).not.toMatch(/\bBuffer\./)
  })

  it('2. issues, verifies, rotates, revokes, and monotonically attenuates oa1.* HMAC-SHA256 tokens', async () => {
    const secretV1 = 'signing-secret-v1-alpha-2026'
    const secretV2 = 'signing-secret-v2-beta-2026'
    const nowSec = 1_800_000_000

    const engine = createAuthEngine({
      issuer: 'oa-auth-test',
      audience: 'oa-surfaces',
      signingKeys: { k1: secretV1, k2: secretV2 },
      defaultSigningKeyId: 'k2',
      now: () => nowSec * 1000,
    })

    const parentToken = await engine.issueToken(
      {
        sub: 'svc:orchestrator',
        roles: ['orchestrator'],
        scopes: ['fs:read', 'fs:write', 'mcp:tools:list', 'mcp:tools:call:*', 'vault:read'],
        surfaces: ['filesystem', 'mcp', 'vault'],
        tenants: ['tenant-alpha', 'tenant-beta'],
        filesystem: {
          allowPaths: ['docs/**', 'schemas/**'],
          denyPaths: ['docs/secrets/**'],
          workspacePolicy: 'isolated-write',
          maxReadBytes: 1024,
        },
        ttlSec: 600,
      },
      { kid: 'k1' },
    )

    expect(parentToken.startsWith('oa1.')).toBe(true)
    const inspected = inspectSignedAuthToken(parentToken)
    expect(inspected.ok).toBe(true)
    expect(inspected.claims?.kid).toBe('k1')
    expect(inspected.claims?.sub).toBe('svc:orchestrator')

    const verified = await verifySignedAuthToken(parentToken, {
      signingKeys: { k1: secretV1, k2: secretV2 },
      expectedIssuer: 'oa-auth-test',
      expectedAudience: 'oa-surfaces',
      nowSec: nowSec + 10,
    })
    expect(verified.ok).toBe(true)
    expect(verified.principal?.id).toBe('svc:orchestrator')

    // Expired token rejected
    const expired = await verifySignedAuthToken(parentToken, {
      signingKeys: { k1: secretV1 },
      nowSec: nowSec + 700,
    })
    expect(expired.ok).toBe(false)
    expect(expired.code).toBe('TOKEN_EXPIRED')

    // Not-before token rejected before nbf
    const futureToken = await issueSignedAuthToken(
      {
        sub: 'svc:future',
        scopes: ['fs:read'],
        nbfSec: nowSec + 300,
        ttlSec: 600,
        nowSec,
      },
      secretV2,
    )
    const notYet = await verifySignedAuthToken(futureToken, {
      signingKeys: { k2: secretV2 },
      nowSec,
    })
    expect(notYet.ok).toBe(false)
    expect(notYet.code).toBe('TOKEN_NOT_YET_VALID')

    // Tampered token rejected
    const tampered = `${parentToken.slice(0, -1)}${parentToken.endsWith('A') ? 'B' : 'A'}`
    const tamperRes = await verifySignedAuthToken(tampered, {
      signingKeys: { k1: secretV1 },
      nowSec: nowSec + 10,
    })
    expect(tamperRes.ok).toBe(false)
    expect(tamperRes.code).toBe('INVALID_SIGNATURE')

    // Monotonic attenuation succeeds for narrower scope/surface/tenant/TTL/policy
    const childToken = await engine.attenuateToken(parentToken, {
      scopes: ['fs:read'],
      surfaces: ['filesystem'],
      tenants: ['tenant-alpha'],
      filesystem: {
        allowPaths: ['docs/**'],
        workspacePolicy: 'read-only',
        maxReadBytes: 512,
      },
      ttlSec: 120,
    })
    const childVerified = await verifySignedAuthToken(childToken, {
      signingKeys: { k1: secretV1, k2: secretV2 },
      expectedIssuer: 'oa-auth-test',
      expectedAudience: 'oa-surfaces',
      nowSec: nowSec + 5,
    })
    expect(childVerified.ok).toBe(true)
    expect(childVerified.principal?.keyId).toBe('k2')
    expect(childVerified.principal?.delegationChain).toEqual(['svc:orchestrator'])
    expect(childVerified.principal?.filesystem?.denyPaths).toEqual(['docs/secrets/**'])
    expect(childVerified.principal?.filesystem?.maxReadBytes).toBe(512)
    expect(childVerified.principal?.expiresAt).toBe(nowSec + 120)

    // Escalation attempts MUST fail closed
    await expect(
      engine.attenuateToken(parentToken, { scopes: ['vault:write'] }),
    ).rejects.toThrow(AuthError)
    await expect(
      engine.attenuateToken(parentToken, { surfaces: ['cli'] }),
    ).rejects.toThrow(AuthError)
    await expect(
      engine.attenuateToken(parentToken, {
        filesystem: { workspacePolicy: 'workspace-write' },
      }),
    ).rejects.toThrow(AuthError)

    // Revocation by jti blocks subsequent verification immediately
    engine.revokeTokenId(inspected.claims!.jti)
    const revokedRes = await engine.authenticate({ scheme: 'signed-token', token: parentToken })
    expect(revokedRes.allowed).toBe(false)
    expect(revokedRes.code).toBe('TOKEN_REVOKED')
  })

  it('3. enforces AuthPolicySpec, static Bearer/API-Key, custom verifiers, dual-header conflict, and redacted audit events', async () => {
    const auditEvents: AuthAuditEvent[] = []
    const policy: AuthPolicySpec = {
      format: AUTH_POLICY_FORMAT,
      id: 'test-policy',
      version: '1.0.0',
      mode: 'enforce',
      signingKeys: [{ kid: 'k1', secretEnv: 'TEST_SIGNING_SECRET', active: true }],
      principals: [
        {
          id: 'bot:reader',
          roles: ['reader'],
          scopes: ['fs:read', 'mcp:tools:list'],
          surfaces: ['filesystem', 'mcp'],
          tokenEnv: 'TEST_READER_BEARER',
          apiKeyEnv: 'TEST_READER_APIKEY',
        },
      ],
    }

    const validation = validateAuthPolicySpec(policy)
    expect(validation.ok).toBe(true)

    const customVerifier: AuthVerifier = {
      name: 'cf-access-stub',
      verify(cred) {
        if (!cred.token.startsWith('cf-')) return { matched: false, ok: false }
        if (cred.token === 'cf-valid-user') {
          return {
            matched: true,
            ok: true,
            principal: {
              id: 'user:alice',
              scheme: 'custom',
              roles: ['reviewer'],
              scopes: ['studio:read'],
              surfaces: ['studio'],
            },
          }
        }
        return { matched: true, ok: false, code: 'INVALID_CREDENTIAL', reason: 'Bad cf token' }
      },
    }

    const engine = buildAuthEngineFromPolicy({
      policy,
      env: {
        TEST_SIGNING_SECRET: 'policy-signing-key-2026',
        TEST_READER_BEARER: 'raw-secret-bearer-token-xyz',
        TEST_READER_APIKEY: 'raw-secret-apikey-abc',
      },
      customVerifiers: [customVerifier],
      auditSink: (ev) => {
        auditEvents.push(ev)
      },
    })

    // Conflicting Authorization + X-API-Key rejected
    const conflicting = extractCredentialFromHeaders({
      authorization: 'Bearer raw-secret-bearer-token-xyz',
      'x-api-key': 'raw-secret-apikey-abc',
    })
    const conflictDecision = await engine.authenticateAndAuthorize(conflicting, {
      surface: 'filesystem',
      action: 'fs:read',
      requiredScopes: ['fs:read'],
    })
    expect(conflictDecision.allowed).toBe(false)
    expect(conflictDecision.httpStatus).toBe(401)

    // API key works on allowed surface, fails on disallowed surface
    const apiKeyCred = extractCredentialFromHeaders({ 'x-api-key': 'raw-secret-apikey-abc' })
    const okDecision = await engine.authenticateAndAuthorize(apiKeyCred, {
      surface: 'filesystem',
      action: 'fs:read',
      requiredScopes: ['fs:read'],
    })
    expect(okDecision.allowed).toBe(true)
    expect(okDecision.principal?.id).toBe('bot:reader')

    const deniedSurface = await engine.authenticateAndAuthorize(apiKeyCred, {
      surface: 'vault',
      action: 'vault:read',
      requiredScopes: ['vault:read'],
    })
    expect(deniedSurface.allowed).toBe(false)
    expect(deniedSurface.code).toBe('SURFACE_FORBIDDEN')

    // Custom verifier works
    const customRes = await engine.authenticateAndAuthorize(
      { scheme: 'bearer', token: 'cf-valid-user' },
      { surface: 'studio', action: 'studio:read', requiredScopes: ['studio:read'] },
    )
    expect(customRes.allowed).toBe(true)
    expect(customRes.principal?.id).toBe('user:alice')

    // Raw secrets MUST NEVER appear in audit logs
    const auditJson = JSON.stringify(auditEvents)
    expect(auditJson).not.toContain('raw-secret-bearer-token-xyz')
    expect(auditJson).not.toContain('raw-secret-apikey-abc')
    expect(auditEvents.length).toBeGreaterThanOrEqual(4)
  })

  it('4. enforces authenticated filesystem ACLs, byte limits, read-only policy, traversal & symlink escape blocks', async () => {
    const rootDir = makeTempDir('oa-auth-fs-')
    const outsideDir = makeTempDir('oa-auth-fs-outside-')
    mkdirSync(join(rootDir, 'docs/public'), { recursive: true })
    mkdirSync(join(rootDir, 'docs/private'), { recursive: true })
    writeFileSync(join(rootDir, 'docs/public/guide.md'), '# Public Guide\nHello world\n', 'utf8')
    writeFileSync(join(rootDir, 'docs/private/secret.md'), 'TOP SECRET', 'utf8')
    writeFileSync(join(outsideDir, 'escape.txt'), 'OUTSIDE FILE', 'utf8')
    symlinkSync(join(outsideDir, 'escape.txt'), join(rootDir, 'docs/public/symlink-escape.txt'))

    const engine = createAuthEngine({
      signingKeys: { default: 'fs-secret-key-2026' },
    })
    const authFs = createAuthenticatedFilesystem({ rootDir, engine })

    const readerToken = await engine.issueToken({
      sub: 'agent:doc-reader',
      scopes: ['fs:read', 'fs:list', 'fs:scan'],
      surfaces: ['filesystem'],
      filesystem: {
        allowPaths: ['docs/**'],
        denyPaths: ['docs/private/**'],
        workspacePolicy: 'read-only',
        maxReadBytes: 128,
      },
    })
    const writerToken = await engine.issueToken({
      sub: 'agent:doc-writer',
      scopes: ['fs:read', 'fs:write', 'fs:delete', 'fs:list'],
      surfaces: ['filesystem'],
      filesystem: {
        allowPaths: ['docs/public/**'],
        workspacePolicy: 'isolated-write',
        maxWriteBytes: 32,
      },
    })

    // Allowed read inside docs/public/**
    const content = await authFs.readTextFile('docs/public/guide.md', {
      credential: { scheme: 'signed-token', token: readerToken },
    })
    expect(content).toContain('# Public Guide')

    // Denied read in docs/private/** (denyPaths beats allowPaths)
    await expect(
      authFs.readTextFile('docs/private/secret.md', {
        credential: { scheme: 'signed-token', token: readerToken },
      }),
    ).rejects.toMatchObject({ code: 'PATH_DENIED' })

    // Traversal '..' blocked
    await expect(
      authFs.readTextFile('../outside/escape.txt', {
        credential: { scheme: 'signed-token', token: readerToken },
      }),
    ).rejects.toMatchObject({ code: 'PATH_DENIED' })

    // Symlink pointing outside rootDir blocked!
    await expect(
      authFs.readTextFile('docs/public/symlink-escape.txt', {
        credential: { scheme: 'signed-token', token: readerToken },
      }),
    ).rejects.toMatchObject({ code: 'PATH_DENIED' })

    // Read-only principal cannot write
    await expect(
      authFs.writeTextFile('docs/public/new.md', 'hi', {
        credential: { scheme: 'signed-token', token: readerToken },
      }),
    ).rejects.toMatchObject({ code: 'SCOPE_DENIED' })

    // Writer can write small file, blocked when exceeding maxWriteBytes
    const wr = await authFs.writeTextFile('docs/public/note.md', 'ok-small', {
      credential: { scheme: 'signed-token', token: writerToken },
    })
    expect(wr.bytesWritten).toBe(8)

    await expect(
      authFs.writeTextFile('docs/public/huge.md', 'x'.repeat(64), {
        credential: { scheme: 'signed-token', token: writerToken },
      }),
    ).rejects.toMatchObject({ code: 'BYTE_LIMIT_EXCEEDED' })

    // Authenticated workspace scan filters out denied paths automatically
    const scanRes = await authFs.scan({
      credential: { scheme: 'signed-token', token: readerToken },
    })
    const scannedPaths = scanRes.manifest.files.map((f) => f.path)
    expect(scannedPaths).toContain('docs/public/guide.md')
    expect(scannedPaths).not.toContain('docs/private/secret.md')
  })

  it('5. guards CLI subprocess execution with ACL + attenuated child token AND exercises oa-authoring auth/scan CLI', async () => {
    const workDir = makeTempDir('oa-auth-cli-')
    const fixtureScript = join(workDir, 'echo-cli.mjs')
    writeFileSync(
      fixtureScript,
      `console.log(JSON.stringify({ ok: true, argv: process.argv.slice(2), hasChildToken: Boolean(process.env.OA_AUTH_TOKEN), tokenPrefix: (process.env.OA_AUTH_TOKEN || '').slice(0, 4), leakedSecret: process.env.FORBIDDEN_VAR || null }))\n`,
      'utf8',
    )
    writeFileSync(join(workDir, 'doc.md'), '# Doc\n\nBody.\n', 'utf8')

    const secret = 'cli-signing-secret-2026'
    const engine = createAuthEngine({ signingKeys: { default: secret } })
    const cliToken = await engine.issueToken({
      sub: 'svc:cli-runner',
      scopes: ['cli:exec:echo-cli', 'fs:scan'],
      surfaces: ['cli', 'filesystem'],
      cli: {
        allowBinaries: ['echo-cli'],
        allowSubcommands: ['status'],
        denyArgPatterns: ['--eval', 'rm -rf'],
        allowCwds: [workDir],
        allowEnvKeys: ['SAFE_VAR'],
      },
      filesystem: { allowPaths: ['**/*.md'] },
    })

    // Allowed invocation with env filtering + attenuated child token
    const okRes = await executeAuthenticatedCliJsonTransport({
      engine,
      credential: { scheme: 'signed-token', token: cliToken },
      binary: 'echo-cli',
      bundlePath: fixtureScript,
      args: ['status', '--format', 'json'],
      cwd: workDir,
      envOverrides: { SAFE_VAR: 'yes', FORBIDDEN_VAR: 'should-be-stripped' },
      attenuateChildToken: true,
    })
    expect(okRes.ok).toBe(true)
    expect(okRes.principalId).toBe('svc:cli-runner')
    expect(okRes.data?.hasChildToken).toBe(true)
    expect(okRes.data?.tokenPrefix).toBe('oa1.')
    expect(okRes.data?.leakedSecret).toBeNull()

    // Denied subcommand
    await expect(
      authorizeCliInvocation(engine, {
        credential: { scheme: 'signed-token', token: cliToken },
        binary: 'echo-cli',
        args: ['delete'],
        cwd: workDir,
      }),
    ).rejects.toMatchObject({ code: 'SUBCOMMAND_DENIED' })

    // Denied arg pattern
    await expect(
      authorizeCliInvocation(engine, {
        credential: { scheme: 'signed-token', token: cliToken },
        binary: 'echo-cli',
        args: ['status', '--eval=1+1'],
        cwd: workDir,
      }),
    ).rejects.toMatchObject({ code: 'ARG_DENIED' })

    // oa-authoring auth CLI: issue -> inspect -> verify -> check-policy -> authenticated scan
    const issuedJson = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI_DIST,
          'auth',
          'issue',
          '--secret-env',
          'OA_TEST_SECRET',
          '--sub',
          'cli:operator',
          '--scopes',
          'fs:scan,vault:read',
          '--surfaces',
          'filesystem,vault',
          '--allow-paths',
          '**/*.md',
          '--ttl',
          '300',
          '--json',
        ],
        {
          env: { ...process.env, OA_TEST_SECRET: secret },
          encoding: 'utf8',
        },
      ),
    ) as { ok: boolean; token: string; claims: { sub: string } }
    expect(issuedJson.ok).toBe(true)
    expect(issuedJson.token.startsWith('oa1.')).toBe(true)
    expect(issuedJson.claims.sub).toBe('cli:operator')

    const inspectOut = JSON.parse(
      execFileSync(process.execPath, [CLI_DIST, 'auth', 'inspect', '--token-env', 'MY_TOK', '--json'], {
        env: { ...process.env, MY_TOK: issuedJson.token },
        encoding: 'utf8',
      }),
    ) as { ok: boolean; claims: { sub: string } }
    expect(inspectOut.ok).toBe(true)
    expect(inspectOut.claims.sub).toBe('cli:operator')

    const verifyOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI_DIST,
          'auth',
          'verify',
          '--token-env',
          'MY_TOK',
          '--secret-env',
          'OA_TEST_SECRET',
          '--surface',
          'filesystem',
          '--scope',
          'fs:scan',
          '--json',
        ],
        {
          env: { ...process.env, MY_TOK: issuedJson.token, OA_TEST_SECRET: secret },
          encoding: 'utf8',
        },
      ),
    ) as { allowed: boolean; principal: { id: string } }
    expect(verifyOut.allowed).toBe(true)
    expect(verifyOut.principal.id).toBe('cli:operator')

    const scanOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI_DIST,
          'scan',
          '--dir',
          workDir,
          '--auth-secret-env',
          'OA_TEST_SECRET',
          '--token-env',
          'MY_TOK',
          '--json',
        ],
        {
          env: { ...process.env, MY_TOK: issuedJson.token, OA_TEST_SECRET: secret },
          encoding: 'utf8',
        },
      ),
    ) as { ok: boolean; manifest: { files: Array<{ path: string }> } }
    expect(scanOut.ok).toBe(true)
    expect(scanOut.manifest.files.map((f) => f.path)).toContain('doc.md')

    // Policy check CLI
    const policyPath = join(workDir, 'auth-policy.json')
    writeFileSync(
      policyPath,
      JSON.stringify({
        format: AUTH_POLICY_FORMAT,
        id: 'cli-test-policy',
        version: '1.0.0',
        signingKeys: [{ kid: 'default', secretEnv: 'OA_TEST_SECRET', active: true }],
      }),
      'utf8',
    )
    const policyCheckOut = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_DIST, 'auth', 'check-policy', '--policy', policyPath, '--json'],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean }
    expect(policyCheckOut.ok).toBe(true)
  })

  it('6. enforces MCP auth, tool filtering, STDIO attenuated credential forwarding, and Streamable HTTP MCP client auth', async () => {
    const workDir = makeTempDir('oa-auth-mcp-')
    const mockMcpScript = join(workDir, 'mock-auth-mcp.mjs')
    writeFileSync(
      mockMcpScript,
      `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2026-07-28', capabilities: { tools: {} } } }))
  } else if (msg.method === 'tools/call') {
    const metaAuth = msg.params?._meta?.authorization || null
    const envTok = process.env.OA_AUTH_TOKEN || null
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        isError: false,
        content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: msg.params.name, hasEnvTok: Boolean(envTok && envTok.startsWith('oa1.')), hasMetaAuth: Boolean(metaAuth && metaAuth.startsWith('Bearer oa1.')) }) }]
      }
    }))
  }
})
`,
      'utf8',
    )

    const engine = createAuthEngine({ signingKeys: { default: 'mcp-secret-2026' } })
    const mcpToken = await engine.issueToken({
      sub: 'agent:mcp-caller',
      scopes: ['mcp:connect', 'mcp:tools:list', 'mcp:tools:call:*'],
      surfaces: ['mcp'],
      mcp: {
        allowServers: ['mock-mcp'],
        allowTools: ['safe_read', 'echo_tool'],
        denyTools: ['danger_delete'],
      },
    })

    // Direct guard + tool list filtering + credential stripping
    const authRes = await authorizeMcpJsonRpcRequest(engine, {
      method: 'tools/call',
      params: {
        name: 'safe_read',
        arguments: { path: 'a.md' },
        _meta: { authorization: `Bearer ${mcpToken}`, traceId: 'tr-1' },
      },
      serverId: 'mock-mcp',
    })
    expect(authRes.decision.allowed).toBe(true)
    expect((authRes.sanitizedParams._meta as Record<string, unknown>)?.authorization).toBeUndefined()
    expect((authRes.sanitizedParams._meta as Record<string, unknown>)?.traceId).toBe('tr-1')

    const visible = filterAuthorizedMcpTools(
      authRes.decision.principal!,
      [{ name: 'safe_read' }, { name: 'danger_delete' }, { name: 'other_tool' }],
      { serverId: 'mock-mcp' },
    )
    expect(visible.map((t) => t.name)).toEqual(['safe_read'])

    // STDIO MCP client with local engine check + attenuated child token forwarding
    const stdioOk = await executeStdioMcpTool({
      server: 'mock-mcp',
      bundlePath: mockMcpScript,
      toolName: 'echo_tool',
      arguments: { hello: 'world' },
      auth: {
        engine,
        credential: mcpToken,
        attenuateChildToken: true,
        injectJsonRpcMeta: true,
      },
    })
    expect(stdioOk.ok).toBe(true)
    expect(stdioOk.data?.hasEnvTok).toBe(true)
    expect(stdioOk.data?.hasMetaAuth).toBe(true)

    // Denied tool blocked locally BEFORE spawning
    const stdioDenied = await executeStdioMcpTool({
      server: 'mock-mcp',
      bundlePath: mockMcpScript,
      toolName: 'danger_delete',
      auth: { engine, credential: mcpToken },
    })
    expect(stdioDenied.ok).toBe(false)
    expect(stdioDenied.error).toMatch(/denied/i)

    // Streamable HTTP MCP client against authenticated gateway route
    const gateway = createAuthGateway({
      engine,
      routes: [
        {
          id: 'mcp-http',
          pathPrefix: '/mcp',
          surface: 'mcp',
          methods: ['POST'],
          handler: async (req, ctx) => {
            const body = (await req.json()) as { id: number; params: { name: string } }
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  isError: false,
                  structuredContent: { ok: true, principalId: ctx.principal?.id, tool: body.params.name },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          },
        },
      ],
    })
    const srv = await createAuthGatewayNodeServer(gateway, { port: 0 })
    closeHooks.push(() => srv.close())

    const httpOk = await executeStreamableHttpMcpTool({
      endpointUrl: `${srv.url}/mcp`,
      serverId: 'mock-mcp',
      toolName: 'safe_read',
      auth: { engine, credential: mcpToken },
    })
    expect(httpOk.ok).toBe(true)
    expect(httpOk.data?.principalId).toBe('agent:mcp-caller')

    const httpUnauth = await executeStreamableHttpMcpTool({
      endpointUrl: `${srv.url}/mcp`,
      toolName: 'safe_read',
    })
    expect(httpUnauth.ok).toBe(false)
    expect(httpUnauth.httpStatus).toBe(401)
  })

  it('7. mounts Vault + Filesystem + CLI + Reverse Proxy behind Composable Auth Gateway with attenuation, anti-spoofing, and 429 rate limits', async () => {
    const workDir = makeTempDir('oa-auth-gw-')
    const fsDir = join(workDir, 'fs-root')
    const vaultWs = join(workDir, 'vault-ws')
    mkdirSync(fsDir, { recursive: true })
    mkdirSync(vaultWs, { recursive: true })
    writeFileSync(join(fsDir, 'hello.txt'), 'gateway-fs-ok', 'utf8')
    writeFileSync(join(vaultWs, 'spec.md'), '# Vault Spec\n', 'utf8')
    const cliScript = join(workDir, 'ping-cli.mjs')
    writeFileSync(cliScript, `console.log(JSON.stringify({ ok: true, pong: true }))\n`, 'utf8')

    const vaultMgr = await initSpecVault({ workspaceDir: vaultWs })
    closeHooks.push(() => vaultMgr.close())
    await vaultMgr.commitWorkspace({ message: 'init' })

    const engine = createAuthEngine({ signingKeys: { default: 'gw-master-secret-2026' } })
    const authFs = createAuthenticatedFilesystem({ rootDir: fsDir, engine })

    // Downstream mock upstream server proving header anti-spoofing & attenuated token minting
    const upstreamGateway = createAuthGateway({
      engine,
      routes: [
        {
          id: 'downstream-echo',
          pathPrefix: '/downstream',
          surface: 'gateway',
          handler: async (req, ctx) =>
            new Response(
              JSON.stringify({
                ok: true,
                principalId: ctx.principal?.id,
                delegationChain: ctx.principal?.delegationChain ?? [],
                scopes: ctx.principal?.scopes ?? [],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        },
      ],
    })
    const upstreamSrv = await createAuthGatewayNodeServer(upstreamGateway, { port: 0 })
    closeHooks.push(() => upstreamSrv.close())

    const mainGateway = createAuthGateway({
      engine,
      gatewayId: 'test-main-gw',
      rateLimit: { maxRequests: 8, windowMs: 60_000 },
      routes: [
        {
          id: 'vault-route',
          pathPrefix: '/v1/vault',
          surface: 'vault',
          stripAuthHeaders: false,
          handler: (req) => createSpecVaultHttpHandler(vaultMgr.store, { auth: engine })(req),
        },
        {
          id: 'fs-route',
          pathPrefix: '/v1/fs',
          surface: 'filesystem',
          stripPrefix: true,
          handler: createAuthenticatedFilesystemHttpHandler(authFs),
        },
        {
          id: 'cli-route',
          pathPrefix: '/v1/cli',
          surface: 'cli',
          methods: ['POST'],
          stripPrefix: true,
          handler: createAuthenticatedCliHttpHandler({
            engine,
            customBinaries: { 'ping-cli': cliScript },
            defaultCwd: workDir,
          }),
        },
        {
          id: 'proxy-route',
          pathPrefix: '/downstream',
          surface: 'gateway',
          requiredScopes: ['gateway:proxy'],
          attenuateDownstream: true,
          attenuatedTtlSec: 30,
          handler: createGatewayHttpProxyHandler({ targetBaseUrl: upstreamSrv.url }),
        },
      ],
    })
    const srv = await createAuthGatewayNodeServer(mainGateway, { port: 0 })
    closeHooks.push(() => srv.close())

    // Public gateway health
    const healthRes = await fetch(`${srv.url}/_gateway/health`)
    expect(healthRes.status).toBe(200)
    const healthJson = (await healthRes.json()) as { ok: boolean; routes: unknown[] }
    expect(healthJson.ok).toBe(true)
    expect(healthJson.routes).toHaveLength(4)

    // Multi-surface token
    const multiToken = await engine.issueToken({
      sub: 'user:lead',
      scopes: [
        'gateway:proxy',
        'fs:read',
        'cli:exec:ping-cli',
        'vault:health',
        'vault:read',
      ],
      surfaces: ['gateway', 'filesystem', 'cli', 'vault'],
      vault: { allowRefs: ['heads/main'], operations: ['health', 'read'] },
    })

    // /_gateway/whoami returns principal info and ignores spoofed x-oa-principal-id header
    const whoRes = await fetch(`${srv.url}/_gateway/whoami`, {
      headers: {
        authorization: `Bearer ${multiToken}`,
        'x-oa-principal-id': 'evil-spoof',
      },
    })
    expect(whoRes.status).toBe(200)
    const whoJson = (await whoRes.json()) as { principal: { id: string } }
    expect(whoJson.principal.id).toBe('user:lead')

    // Filesystem through gateway
    const fsRes = await fetch(`${srv.url}/v1/fs/file?path=hello.txt`, {
      headers: { authorization: `Bearer ${multiToken}` },
    })
    expect(fsRes.status).toBe(200)
    expect(((await fsRes.json()) as { content: string }).content).toBe('gateway-fs-ok')

    // CLI through gateway
    const cliRes = await fetch(`${srv.url}/v1/cli/exec`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${multiToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ binary: 'ping-cli', args: [] }),
    })
    expect(cliRes.status).toBe(200)
    expect(((await cliRes.json()) as { data: { pong: boolean } }).data.pong).toBe(true)

    // Vault read allowed, vault write denied (403 SCOPE_DENIED)
    const vaultHealthRes = await fetch(`${srv.url}/v1/vault/health`, {
      headers: { authorization: `Bearer ${multiToken}` },
    })
    expect(vaultHealthRes.status).toBe(200)

    const vaultWriteDenied = await fetch(
      `${srv.url}/v1/vault/objects/b3:${'a'.repeat(64)}`,
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${multiToken}` },
        body: new Uint8Array([1, 2, 3]),
      },
    )
    expect(vaultWriteDenied.status).toBe(403)

    // Reverse proxy with automatic attenuated downstream token
    const proxyRes = await fetch(`${srv.url}/downstream/check`, {
      headers: { authorization: `Bearer ${multiToken}` },
    })
    expect(proxyRes.status).toBe(200)
    const proxyJson = (await proxyRes.json()) as {
      principalId: string
      delegationChain: string[]
      scopes: string[]
    }
    expect(proxyJson.principalId).toBe('user:lead')
    expect(proxyJson.delegationChain).toEqual(['user:lead'])
    expect(proxyJson.scopes).toEqual(['gateway:proxy'])

    // Rate limit kicks in after maxRequests (8) for same principal
    let got429 = false
    for (let i = 0; i < 6; i += 1) {
      const r = await fetch(`${srv.url}/v1/vault/health`, {
        headers: { authorization: `Bearer ${multiToken}` },
      })
      if (r.status === 429) {
        got429 = true
        expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
        break
      }
    }
    expect(got429).toBe(true)
  })

  it('8. proves cross-language TS <-> Rust oa1.* HMAC-SHA256 token interop across Rust HTTP Vault AND Rust STDIO MCP', async () => {
    if (!existsSync(RUST_BIN)) {
      return
    }
    const workDir = makeTempDir('oa-auth-rust-interop-')
    writeFileSync(join(workDir, 'doc.md'), '# Rust Auth Interop\n\nSection body.\n', 'utf8')
    const vaultMgr = await initSpecVault({ workspaceDir: workDir })
    await vaultMgr.commitWorkspace({ message: 'rust-interop-init' })
    const vaultDir = vaultMgr.vaultDir
    await vaultMgr.close()

    const sharedSecret = 'cross-lang-hmac-secret-2026'

    // Issue two TS tokens: read-only vault token & narrow MCP token (only vault_scan allowed)
    const tsVaultReadToken = await issueSignedAuthToken(
      {
        sub: 'ts:vault-reader',
        scopes: ['vault:health', 'vault:read'],
        surfaces: ['vault'],
        tenants: ['tenant-1'],
        vault: { allowVaultKeys: ['tenant-1'], operations: ['health', 'read'] },
        kid: 'default',
        ttlSec: 300,
      },
      sharedSecret,
    )

    const tsMcpScanOnlyToken = await issueSignedAuthToken(
      {
        sub: 'ts:mcp-scanner',
        scopes: ['mcp:connect', 'mcp:tools:list', 'mcp:tools:call:vault_scan'],
        surfaces: ['mcp'],
        mcp: {
          allowServers: ['spec-vault-rs'],
          allowTools: ['vault_scan'],
          operations: ['connect', 'tools-list', 'tools-call'],
        },
        kid: 'default',
        ttlSec: 300,
      },
      sharedSecret,
    )

    // A) Rust HTTP server with --auth-secret-env verifying TS-issued oa1.* token
    const rustProc = spawn(
      RUST_BIN,
      [
        'serve',
        '--vault-dir',
        vaultDir,
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--auth-secret-env',
        'RUST_VAULT_SIGNING_SECRET',
        '--json',
      ],
      {
        env: { ...process.env, RUST_VAULT_SIGNING_SECRET: sharedSecret },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    childProcs.push(rustProc)

    const rustUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let out = ''
      const timer = setTimeout(() => rejectUrl(new Error(`Rust serve timeout: ${out}`)), 10_000)
      rustProc.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8')
        const nl = out.indexOf('\n')
        if (nl >= 0) {
          clearTimeout(timer)
          const parsed = JSON.parse(out.slice(0, nl)) as { url: string }
          resolveUrl(parsed.url)
        }
      })
      rustProc.once('exit', (code) => {
        clearTimeout(timer)
        rejectUrl(new Error(`Rust serve exited (${code}): ${out}`))
      })
    })

    // Unauth -> 401
    expect((await fetch(`${rustUrl}/v1/vault/health`)).status).toBe(401)
    // Valid TS oa1.* token + matching tenant -> 200
    const rustHealth = await fetch(`${rustUrl}/v1/vault/health`, {
      headers: {
        authorization: `Bearer ${tsVaultReadToken}`,
        'x-vault-key': 'tenant-1',
      },
    })
    expect(rustHealth.status).toBe(200)
    // Wrong tenant -> 403 TENANT_FORBIDDEN
    const wrongTenant = await fetch(`${rustUrl}/v1/vault/health`, {
      headers: {
        authorization: `Bearer ${tsVaultReadToken}`,
        'x-vault-key': 'tenant-2',
      },
    })
    expect(wrongTenant.status).toBe(403)
    // Write operation with read-only TS token -> 403 SCOPE_DENIED
    const writeDenied = await fetch(`${rustUrl}/v1/vault/objects/b3:${'0'.repeat(64)}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${tsVaultReadToken}`,
        'x-vault-key': 'tenant-1',
      },
      body: new Uint8Array([1, 2]),
    })
    expect(writeDenied.status).toBe(403)

    // B) Rust STDIO MCP server with --auth-secret-env verifying TS-issued oa1.* token
    const mcpProc = spawn(
      RUST_BIN,
      [
        'mcp',
        '--workspace',
        workDir,
        '--vault-dir',
        vaultDir,
        '--auth-secret-env',
        'RUST_MCP_SIGNING_SECRET',
      ],
      {
        env: { ...process.env, RUST_MCP_SIGNING_SECRET: sharedSecret },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    childProcs.push(mcpProc)

    const responses: Array<Record<string, unknown>> = []
    const sendAndCollect = async (): Promise<void> => {
      const lines = [
        // 1. Unauthenticated initialize -> -32001
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        // 2. Authenticated initialize via _meta.authorization -> OK
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'initialize',
          params: { _meta: { authorization: `Bearer ${tsMcpScanOnlyToken}` } },
        }),
        // 3. tools/list inherits session principal -> filtered strictly to ['vault_scan']
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
        // 4. Denied tool vault_status -> -32003
        JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'vault_status', arguments: {} },
        }),
        // 5. Allowed tool vault_scan -> OK
        JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'vault_scan', arguments: {} },
        }),
      ]
      await new Promise<void>((res, rej) => {
        let buf = ''
        const timer = setTimeout(() => rej(new Error('Rust MCP timeout')), 10_000)
        mcpProc.stdout.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          const parts = buf.split('\n')
          buf = parts.pop() ?? ''
          for (const p of parts) {
            if (!p.trim()) continue
            responses.push(JSON.parse(p) as Record<string, unknown>)
            if (responses.length === 5) {
              clearTimeout(timer)
              res()
            }
          }
        })
        mcpProc.stdin.write(`${lines.join('\n')}\n`)
        mcpProc.stdin.end()
      })
    }

    await sendAndCollect()
    expect((responses[0]?.error as { code?: number })?.code).toBe(-32001)
    expect(responses[1]?.result).toBeDefined()
    const listedTools = ((responses[2]?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
      (t) => t.name,
    )
    expect(listedTools).toEqual(['vault_scan'])
    expect((responses[3]?.error as { code?: number })?.code).toBe(-32003)
    const scanCallResult = responses[4]?.result as {
      structuredContent?: { files?: Array<{ path: string }> }
    }
    expect(scanCallResult?.structuredContent?.files?.map((f) => f.path)).toContain('doc.md')
  })
})
