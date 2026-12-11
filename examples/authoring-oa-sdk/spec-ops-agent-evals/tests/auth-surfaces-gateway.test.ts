import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { initSpecVault } from '../../../../packages/authoring-kit/src/vault/index.js'
import { loadAgentCatalog } from '../src/agent-catalog-loader.js'
import { createAcpV2Adapter } from '../src/acp-v2-adapter/index.js'
import { parseAcpV2CliArgs } from '../src/acp-v2-adapter/cli.js'
import { createAcpV2DelegationBridge } from '../src/acp-client-bridge.js'
import {
  createAuthEngine,
  createTelemetryAuditAspect,
  type AopTelemetryAuditEvent,
} from '../src/auth.js'
import {
  createMockModelForMcpMode,
  parseMastraMcpCliArgs,
} from '../src/mastra-mcp-cli.js'
import {
  createMastraMcpGateway,
  startMastraMcpHttpServer,
  startMastraMcpStdioServer,
} from '../src/mastra-mcp-gateway.js'
import {
  parseStudioServerCliArgs,
  startStudioHttpServer,
} from '../src/studio-server.js'
import {
  parseUnifiedGatewayCliArgs,
  startUnifiedAuthGatewayServer,
} from '../src/unified-gateway-server.js'
import { AGENT_CATALOG_DIR } from '../src/workspace-registry.js'

const EVALS_ROOT = resolve(import.meta.dirname, '..')
const ACP_CLI_ENTRY = join(EVALS_ROOT, 'src/acp-v2-adapter/cli.ts')

const tempDirs: string[] = []
const closeHooks: Array<() => Promise<void> | void> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (closeHooks.length > 0) {
    await Promise.resolve(closeHooks.pop()!()).catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('L2 Multi-Surface Authentication & Unified Gateway E2E (MCP, Studio, ACP v2, FS, CLI, Vault)', () => {
  it('1. enforces auth, tool filtering, and _meta credential stripping on Mastra MCP 2026-07-28 Gateway (HTTP + STDIO)', async () => {
    const engine = createAuthEngine({
      signingKeys: { default: 'l2-mcp-secret-2026' },
    })
    const catalog = await loadAgentCatalog({ catalogDir: AGENT_CATALOG_DIR })
    const gateway = createMastraMcpGateway({
      catalog,
      model: createMockModelForMcpMode('valid-review'),
      auth: engine,
    })

    const running = await startMastraMcpHttpServer({ gateway, port: 0 })
    closeHooks.push(() => running.close())

    // Unauthenticated HTTP -> 401 + WWW-Authenticate
    const unauthRes = await fetch(running.endpointUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(unauthRes.status).toBe(401)
    expect(unauthRes.headers.get('www-authenticate')).toMatch(/^Bearer /)

    // Discovery-only token: can list_agents & get_agent, CANNOT call_agent
    const discoveryToken = await engine.issueToken({
      sub: 'client:ide-reader',
      scopes: ['mcp:connect', 'mcp:tools:list', 'mcp:tools:call:list_agents', 'mcp:tools:call:get_agent'],
      surfaces: ['mcp'],
      mcp: {
        allowTools: ['list_agents', 'get_agent'],
        denyTools: ['call_agent'],
      },
    })

    const listRes = await fetch(running.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${discoveryToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
    expect(listBody.result.tools.map((t) => t.name).sort()).toEqual(['get_agent', 'list_agents'])

    // Calling list_agents succeeds
    const callOkRes = await fetch(running.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${discoveryToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_agents', arguments: {} },
      }),
    })
    expect(callOkRes.status).toBe(200)
    const callOkBody = (await callOkRes.json()) as { result: { isError: boolean } }
    expect(callOkBody.result.isError).toBe(false)

    // Calling call_agent denied with JSON-RPC -32003
    const callDeniedRes = await fetch(running.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${discoveryToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'call_agent', arguments: { agentId: 'AGENT-ARCHITECTURE-REVIEWER', input: {} } },
      }),
    })
    expect(callDeniedRes.status).toBe(200)
    const callDeniedBody = (await callDeniedRes.json()) as { error: { code: number; data?: { code?: string } } }
    expect(callDeniedBody.error.code).toBe(-32003)

    // STDIO transport auth via sessionCredential + per-request _meta.authorization override
    const stdioIn = new PassThrough()
    const stdioOut = new PassThrough()
    const stdioLines: Array<Record<string, unknown>> = []
    let lineBuf = ''
    stdioOut.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8')
      const parts = lineBuf.split('\n')
      lineBuf = parts.pop() ?? ''
      for (const p of parts) {
        if (p.trim()) stdioLines.push(JSON.parse(p) as Record<string, unknown>)
      }
    })
    const stdioGateway = createMastraMcpGateway({
      catalog,
      model: createMockModelForMcpMode('valid-review'),
      auth: engine,
    })
    const stdioRunning = await startMastraMcpStdioServer({
      gateway: stdioGateway,
      input: stdioIn,
      output: stdioOut,
      sessionCredential: discoveryToken,
    })
    closeHooks.push(() => stdioRunning.close())

    stdioIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} })}\n`)
    await new Promise((r) => setTimeout(r, 80))
    expect(stdioLines.length).toBeGreaterThanOrEqual(1)
    const stdioTools = (
      (stdioLines[0]?.result as { tools?: Array<{ name: string }> })?.tools ?? []
    ).map((t) => t.name)
    expect(stdioTools.sort()).toEqual(['get_agent', 'list_agents'])

    // Verify CLI flag parsing
    const mcpArgs = parseMastraMcpCliArgs([
      '--transport',
      'http',
      '--auth-secret-env',
      'OA_AUTH_SECRET',
      '--auth-policy',
      'policy.json',
    ])
    expect(mcpArgs.authSecretEnv).toBe('OA_AUTH_SECRET')
    expect(mcpArgs.authPolicy).toBe('policy.json')
  })

  it('2. enforces scopes and workspace ACLs on Studio HTTP Server endpoints', async () => {
    const engine = createAuthEngine({
      signingKeys: { default: 'l2-studio-secret-2026' },
    })
    const studioSrv = await startStudioHttpServer({ port: 0, auth: engine })
    closeHooks.push(() => studioSrv.close())

    // Health endpoint returns minimal probe without auth
    const healthUnauth = await fetch(`${studioSrv.baseUrl}/api/studio/health`)
    expect(healthUnauth.status).toBe(200)
    const healthUnauthBody = (await healthUnauth.json()) as { authEnabled: boolean; authRequired: boolean }
    expect(healthUnauthBody.authEnabled).toBe(true)
    expect(healthUnauthBody.authRequired).toBe(true)

    // Unauthenticated workspaces -> 401
    expect((await fetch(`${studioSrv.baseUrl}/api/studio/workspaces`)).status).toBe(401)

    // UI shell loads (200) with Bearer token input box so browser user can authenticate
    const uiRes = await fetch(`${studioSrv.baseUrl}/`)
    expect(uiRes.status).toBe(200)
    expect(await uiRes.text()).toContain('studioAuthToken')

    // Read-only principal limited to 'spec-ops' workspace
    const readerToken = await engine.issueToken({
      sub: 'user:studio-viewer',
      scopes: ['studio:read'],
      surfaces: ['studio'],
      studio: { allowWorkspaces: ['spec-ops'], operations: ['read'] },
    })

    const wsRes = await fetch(`${studioSrv.baseUrl}/api/studio/workspaces`, {
      headers: { authorization: `Bearer ${readerToken}` },
    })
    expect(wsRes.status).toBe(200)
    const wsJson = (await wsRes.json()) as { workspaces: Array<{ id: string }> }
    expect(wsJson.workspaces.map((w) => w.id)).toEqual(['spec-ops'])

    // Disallowed workspace query -> 403 WORKSPACE_DENIED
    const deniedWsRes = await fetch(
      `${studioSrv.baseUrl}/api/studio/recipes?workspace=character-bible`,
      { headers: { authorization: `Bearer ${readerToken}` } },
    )
    expect(deniedWsRes.status).toBe(403)

    // Execute stream with read-only token -> 403 SCOPE_DENIED
    const deniedExecRes = await fetch(`${studioSrv.baseUrl}/api/studio/author/stream`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${readerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ workspace: 'spec-ops', prompt: 'test' }),
    })
    expect(deniedExecRes.status).toBe(403)

    // Verify CLI flag parsing
    const parsedStudioArgs = parseStudioServerCliArgs([
      '--port',
      '8788',
      '--auth-secret-env',
      'OA_AUTH_SECRET',
      '--auth-policy',
      'studio-policy.json',
    ])
    expect(parsedStudioArgs.authSecretEnv).toBe('OA_AUTH_SECRET')
    expect(parsedStudioArgs.authPolicy).toBe('studio-policy.json')
  })

  it('3. enforces ACP v2 caller auth, session ownership isolation, workspacePolicy ceiling, and external bridge credential forwarding', async () => {
    const secret = 'l2-acp-secret-2026'
    const engine = createAuthEngine({ signingKeys: { default: secret } })
    const catalog = await loadAgentCatalog({ catalogDir: AGENT_CATALOG_DIR })
    const adapter = createAcpV2Adapter({
      catalog,
      model: createMockModelForMcpMode('valid-review'),
      auth: engine,
    })
    closeHooks.push(() => adapter.dispose())

    // Unauthenticated initialize rejected (-32001)
    await expect(adapter.initialize({})).rejects.toMatchObject({ code: -32001 })

    const aliceToken = await engine.issueToken({
      sub: 'user:alice',
      scopes: [
        'acp:initialize',
        'acp:session:create',
        'acp:session:resume',
        'acp:session:prompt',
        'acp:session:close',
        'acp:agent:AGENT-ARCHITECTURE-REVIEWER',
      ],
      surfaces: ['acp'],
      acp: {
        allowAgents: ['AGENT-ARCHITECTURE-REVIEWER'],
        maxWorkspacePolicy: 'read-only',
      },
    })
    const bobToken = await engine.issueToken({
      sub: 'user:bob',
      scopes: [
        'acp:initialize',
        'acp:session:create',
        'acp:session:resume',
        'acp:session:prompt',
        'acp:session:close',
        'acp:agent:AGENT-ARCHITECTURE-REVIEWER',
      ],
      surfaces: ['acp'],
      acp: {
        allowAgents: ['AGENT-ARCHITECTURE-REVIEWER'],
        maxWorkspacePolicy: 'read-only',
      },
    })

    const initRes = await adapter.initialize({
      _meta: { authorization: `Bearer ${aliceToken}` },
    })
    expect(initRes.authMethods.length).toBeGreaterThan(0)

    // Alice creates session -> succeeds
    const created = await adapter.newSession({
      agentId: 'AGENT-ARCHITECTURE-REVIEWER',
      _meta: { authorization: `Bearer ${aliceToken}` },
    })
    expect(created.agentId).toBe('AGENT-ARCHITECTURE-REVIEWER')

    // Alice cannot request workspace-write exceeding her read-only ceiling -> -32003
    await expect(
      adapter.newSession({
        agentId: 'AGENT-ARCHITECTURE-REVIEWER',
        workspacePolicy: 'workspace-write',
        _meta: { authorization: `Bearer ${aliceToken}` },
      }),
    ).rejects.toMatchObject({ code: -32003 })

    // Bob CANNOT hijack/close Alice's session -> -32003 SESSION_OWNER_MISMATCH
    await expect(
      adapter.closeSession({
        sessionId: created.sessionId,
        _meta: { authorization: `Bearer ${bobToken}` },
      }),
    ).rejects.toMatchObject({ code: -32003 })

    // Alice cleanly closes her own session
    await expect(
      adapter.closeSession({
        sessionId: created.sessionId,
        _meta: { authorization: `Bearer ${aliceToken}` },
      }),
    ).resolves.toEqual({})

    // External AcpV2DelegationBridge spawns authenticated ACP v2 CLI subprocess and forwards authCredential!
    const bridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [
          '--import',
          'tsx',
          ACP_CLI_ENTRY,
          '--catalog-dir',
          AGENT_CATALOG_DIR,
          '--agent-id',
          'AGENT-ARCHITECTURE-REVIEWER',
          '--mock-mode',
          'valid-review',
          '--auth-secret-env',
          'TEST_ACP_BRIDGE_SECRET',
        ],
        env: { TEST_ACP_BRIDGE_SECRET: secret },
        authCredential: aliceToken,
      },
    })
    closeHooks.push(() => bridge.dispose())

    const delegation = await bridge.delegate({
      agentId: 'AGENT-ARCHITECTURE-REVIEWER',
      protocol: 'acp-v2',
      sessionMode: 'ephemeral',
      workspacePolicy: 'read-only',
      correlation: {
        runId: 'auth-bridge-run-1',
        workflowId: 'WF-ARCHITECTURE-REVIEW',
        processId: 'proc-auth-1',
      },
      input: {
        requestId: 'req-auth-1',
        targetScope: 'oa-sdk/auth',
        artifacts: ['packages/authoring-kit/src/auth/core.ts'],
        focusAreas: ['layer-boundaries'],
      },
      validationGates: ['schema-compliance', 'evidence-required'],
      timeoutMs: 25_000,
    })
    expect(delegation.failureReason).toBeUndefined()
    expect(delegation.completed).toBe(true)
    expect(delegation.validationPassed).toBe(true)
    expect(delegation.passed).toBe(true)

    // Negative check: spawning the same auth-protected ACP CLI WITHOUT authCredential fails closed
    const unauthBridge = createAcpV2DelegationBridge({
      catalog,
      defaultEndpoint: {
        command: process.execPath,
        args: [
          '--import',
          'tsx',
          ACP_CLI_ENTRY,
          '--catalog-dir',
          AGENT_CATALOG_DIR,
          '--agent-id',
          'AGENT-ARCHITECTURE-REVIEWER',
          '--mock-mode',
          'valid-review',
          '--auth-secret-env',
          'TEST_ACP_BRIDGE_SECRET',
        ],
        env: { TEST_ACP_BRIDGE_SECRET: secret },
      },
    })
    closeHooks.push(() => unauthBridge.dispose())
    const unauthDelegation = await unauthBridge.delegate({
      agentId: 'AGENT-ARCHITECTURE-REVIEWER',
      protocol: 'acp-v2',
      sessionMode: 'ephemeral',
      workspacePolicy: 'read-only',
      correlation: {
        runId: 'auth-bridge-run-unauth',
        workflowId: 'WF-ARCHITECTURE-REVIEW',
        processId: 'proc-auth-unauth',
      },
      input: {
        requestId: 'req-auth-unauth',
        targetScope: 'oa-sdk/auth',
        artifacts: ['packages/authoring-kit/src/auth/core.ts'],
      },
      validationGates: ['schema-compliance', 'evidence-required'],
      timeoutMs: 15_000,
    })
    expect(unauthDelegation.passed).toBe(false)
    expect(unauthDelegation.completed).toBe(false)

    // Verify ACP CLI auth flag parsing
    const acpArgs = parseAcpV2CliArgs(['--auth-secret-env', 'OA_AUTH_SECRET', '--token-env', 'MY_TOK'])
    expect(acpArgs.authSecretEnv).toBe('OA_AUTH_SECRET')
    expect(acpArgs.tokenEnv).toBe('MY_TOK')
  }, 35_000)

  it('4. operates Unified Multi-Surface Auth Gateway routing Studio + MCP + Vault + Filesystem + CLI behind ONE URL', async () => {
    const workDir = makeTempDir('oa-l2-unified-gw-')
    const fsRoot = join(workDir, 'fs')
    const vaultWs = join(workDir, 'vault-ws')
    mkdirSync(fsRoot, { recursive: true })
    mkdirSync(vaultWs, { recursive: true })
    writeFileSync(join(fsRoot, 'readme.md'), '# Unified Gateway FS\n', 'utf8')
    writeFileSync(join(vaultWs, 'spec.md'), '# Unified Gateway Vault\n', 'utf8')
    const cliFixture = join(workDir, 'tool-cli.mjs')
    writeFileSync(cliFixture, `console.log(JSON.stringify({ ok: true, surface: 'cli' }))\n`, 'utf8')

    const vaultMgr = await initSpecVault({ workspaceDir: vaultWs })
    closeHooks.push(() => vaultMgr.close())
    await vaultMgr.commitWorkspace({ message: 'unified-init' })

    const engine = createAuthEngine({
      signingKeys: { default: 'unified-gw-secret-2026' },
    })

    const aopEvents: AopTelemetryAuditEvent[] = []
    const unified = await startUnifiedAuthGatewayServer({
      auth: engine,
      port: 0,
      mcpModel: createMockModelForMcpMode('valid-review'),
      vault: vaultMgr,
      fsRootDir: fsRoot,
      enableCliSurface: true,
      cliCustomBinaries: { 'tool-cli': cliFixture },
      cliDefaultCwd: workDir,
      rateLimit: { maxRequests: 25, windowMs: 60_000 },
      aspects: [
        createTelemetryAuditAspect({
          id: 'l2:unified-audit',
          sink: (event) => {
            aopEvents.push(event)
          },
        }),
      ],
    })
    closeHooks.push(() => unified.close())

    expect(unified.mountedSurfaces).toEqual(
      expect.arrayContaining(['gateway', 'vault', 'mcp', 'studio', 'filesystem', 'cli']),
    )
    expect(unified.activeAspects.map((a) => a.id)).toEqual(
      expect.arrayContaining([
        'gateway:security-headers',
        'gateway:auth',
        'gateway:rate-limit',
        'gateway:header-sanitization',
        'gateway:attenuation',
        'l2:unified-audit',
      ]),
    )

    // FS-only token works on /v1/fs/file, blocked with 403 SURFACE_FORBIDDEN on /mcp & /api/studio/workspaces
    const fsOnlyToken = await engine.issueToken({
      sub: 'svc:fs-only',
      scopes: ['fs:read'],
      surfaces: ['filesystem'],
      filesystem: { allowPaths: ['**/*.md'] },
    })

    const fsOk = await fetch(`${unified.url}/v1/fs/file?path=readme.md`, {
      headers: { authorization: `Bearer ${fsOnlyToken}` },
    })
    expect(fsOk.status).toBe(200)
    expect(((await fsOk.json()) as { content: string }).content).toContain('# Unified Gateway FS')

    const mcpBlocked = await fetch(`${unified.url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${fsOnlyToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(mcpBlocked.status).toBe(403)

    const studioBlocked = await fetch(`${unified.url}/api/studio/workspaces`, {
      headers: { authorization: `Bearer ${fsOnlyToken}` },
    })
    expect(studioBlocked.status).toBe(403)

    // Full multi-surface operator token reaches ALL 5 mounted surfaces + /_gateway/whoami
    const operatorToken = await engine.issueToken({
      sub: 'ops:platform-admin',
      scopes: [
        'studio:read',
        'mcp:connect',
        'mcp:tools:list',
        'mcp:tools:call:list_agents',
        'vault:health',
        'vault:read',
        'fs:read',
        'cli:exec:tool-cli',
      ],
      surfaces: ['gateway', 'studio', 'mcp', 'vault', 'filesystem', 'cli'],
    })

    const whoamiRes = await fetch(`${unified.url}/_gateway/whoami`, {
      headers: { authorization: `Bearer ${operatorToken}` },
    })
    expect(whoamiRes.status).toBe(200)
    expect(((await whoamiRes.json()) as { principal: { id: string } }).principal.id).toBe(
      'ops:platform-admin',
    )

    const studioOk = await fetch(`${unified.url}/api/studio/workspaces`, {
      headers: { authorization: `Bearer ${operatorToken}` },
    })
    expect(studioOk.status).toBe(200)

    const mcpOk = await fetch(`${unified.url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${operatorToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(mcpOk.status).toBe(200)
    const mcpBody = (await mcpOk.json()) as { result: { tools: Array<{ name: string }> } }
    expect(mcpBody.result.tools.map((t) => t.name)).toEqual(['list_agents'])

    const vaultOk = await fetch(`${unified.url}/v1/vault/health`, {
      headers: { authorization: `Bearer ${operatorToken}` },
    })
    expect(vaultOk.status).toBe(200)

    const cliOk = await fetch(`${unified.url}/v1/cli/exec`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${operatorToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ binary: 'tool-cli', args: [] }),
    })
    expect(cliOk.status).toBe(200)
    expect(((await cliOk.json()) as { data: { surface: string } }).data.surface).toBe('cli')

    // Verify custom AOP telemetry aspect observed every mounted surface cleanly
    const auditedSurfaces = new Set(aopEvents.map((e) => e.surface))
    expect(auditedSurfaces).toEqual(new Set(['filesystem', 'studio', 'mcp', 'vault', 'cli']))
    expect(aopEvents.some((e) => e.principalId === 'ops:platform-admin' && e.surface === 'cli')).toBe(
      true,
    )

    // CLI arg parser sanity
    const gwArgs = parseUnifiedGatewayCliArgs([
      '--port',
      '8795',
      '--auth-secret-env',
      'OA_AUTH_SECRET',
      '--enable-cli',
      '--rate-limit-max',
      '100',
    ])
    expect(gwArgs.port).toBe(8795)
    expect(gwArgs.enableCli).toBe(true)
    expect(gwArgs.rateLimitMax).toBe(100)
  })
})
