/**
 * Unified Multi-Surface Authenticated Gateway Server (`pnpm run gateway:serve`).
 *
 * Mounts heterogeneous authoring & orchestration surfaces behind ONE fail-closed
 * `@oa-sdk/authoring-kit/auth` `createAuthGateway`:
 *   - `/_gateway/health`, `/_gateway/whoami` (gateway diagnostics & principal introspection)
 *   - `/api/studio/*`  (surface: `studio`     — Studio Mastra + AI SDK v7 HTTP/SSE API)
 *   - `/mcp`           (surface: `mcp`        — Mastra MCP 2026-07-28 Streamable HTTP Gateway)
 *   - `/v1/vault/*`    (surface: `vault`      — Spec Vault CAS HTTP sync `spec-vault-sync/v1`)
 *   - `/v1/fs/*`       (surface: `filesystem` — Symlink-confined, Path-ACL Authenticated Filesystem)
 *   - `/v1/cli/*`      (surface: `cli`        — Binary/Arg/Cwd-ACL Authenticated CLI Runner)
 *
 * Guardrails:
 *   - Always fail-closed: CLI refuses to boot without at least one auth mechanism
 *     (`--auth-env`, `--auth-secret-env`, or `--auth-policy`).
 *   - Zero `@langchain/*` imports; strips client-spoofed `x-oa-principal-*` headers before dispatch.
 */

import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MastraModelConfig } from '@mastra/core/llm'
import {
  createSpecVaultHttpHandler,
  initSpecVault,
  openSpecVault,
  type SpecVaultManager,
} from '../../../../packages/authoring-kit/src/vault/index.js'
import { loadAgentCatalog, type LoadedAgentCatalog } from './agent-catalog-loader.js'
import { createVercelOpenAiModel } from './aisdk-runner.js'
import {
  createAuthenticatedCliHttpHandler,
  createAuthenticatedFilesystem,
  createAuthenticatedFilesystemHttpHandler,
  createAuthEngineFromCliFlags,
  createAuthGateway,
  createAuthGatewayNodeServer,
  type AopAspectDescriptor,
  type AuthEngine,
  type AuthGatewayInstance,
  type AuthGatewayNodeServerHandle,
  type AuthRateLimitSpec,
  type AuthWorkspacePolicyLevel,
  type CliAspect,
  type FilesystemAspect,
  type GatewayAspect,
  type GatewayRouteBinding,
} from './auth.js'
import { loadEvalEnvironment } from './env-loader.js'
import { initLangfuseTelemetry } from './langfuse-telemetry.js'
import {
  createMockModelForMcpMode,
  type MastraMcpMockMode,
} from './mastra-mcp-cli.js'
import {
  createMastraMcpGateway,
  type MastraAgentCatalogMcpServer,
} from './mastra-mcp-gateway.js'
import { resolveModelLadder } from './model-routing.js'
import { createProcedureDagRuntime, type ProcedureDagRuntime } from './procedure-dag-compiler.js'
import {
  createSlotFillingProcedureRuntime,
  type SlotFillingProcedureRuntime,
} from './slot-filler-workflow.js'
import { createStudioFetchHandler } from './studio-server.js'
import { createStudioStorage, type StudioStorageBackend } from './studio-storage.js'
import { createSpecOpsStudioRuntime, type SpecOpsStudioRuntime } from './studio-workflows.js'
import { AGENT_CATALOG_DIR } from './workspace-registry.js'

export interface StartUnifiedAuthGatewayOptions {
  readonly auth: AuthEngine
  readonly host?: string
  readonly port?: number
  readonly gatewayId?: string
  readonly rateLimit?: AuthRateLimitSpec
  readonly maxBodyBytes?: number
  /** Optional Studio runtime bundle (mounted at `/api/studio` and `/` if enabled). */
  readonly enableStudio?: boolean
  readonly storagePath?: string
  readonly runtime?: SpecOpsStudioRuntime
  readonly procedureRuntime?: SlotFillingProcedureRuntime
  readonly dagRuntime?: ProcedureDagRuntime
  readonly studioStorage?: StudioStorageBackend
  /** Optional Mastra MCP 2026-07-28 gateway (mounted at `/mcp`). */
  readonly enableMcp?: boolean
  readonly catalogDir?: string
  readonly catalog?: LoadedAgentCatalog
  readonly mcpModel?: MastraModelConfig
  readonly mcpGateway?: MastraAgentCatalogMcpServer
  /** Optional Spec Vault (mounted at `/v1/vault`). */
  readonly vaultDir?: string
  readonly vault?: SpecVaultManager
  /** Optional Authenticated Filesystem root (mounted at `/v1/fs`). */
  readonly fsRootDir?: string
  readonly fsDefaultWorkspacePolicy?: AuthWorkspacePolicyLevel
  /** Optional Authenticated CLI HTTP runner (mounted at `/v1/cli`). */
  readonly enableCliSurface?: boolean
  readonly cliCustomBinaries?: Readonly<Record<string, string>>
  readonly cliDefaultCwd?: string
  readonly cliAttenuateChildToken?: boolean
  /** Optional additional custom routes merged into the gateway route table. */
  readonly extraRoutes?: readonly GatewayRouteBinding[]
  /** Optional custom AOP Aspects woven across all mounted gateway routes. */
  readonly aspects?: readonly GatewayAspect[]
  /** Optional custom AOP Aspects woven specifically onto the authenticated filesystem facade. */
  readonly fsAspects?: readonly FilesystemAspect[]
  /** Optional custom AOP Aspects woven specifically onto the authenticated CLI runner. */
  readonly cliAspects?: readonly CliAspect[]
}

export interface RunningUnifiedAuthGateway {
  readonly url: string
  readonly host: string
  readonly port: number
  readonly gateway: AuthGatewayInstance
  readonly nodeServer: AuthGatewayNodeServerHandle
  readonly mountedSurfaces: readonly string[]
  readonly activeAspects: readonly AopAspectDescriptor[]
  readonly mcpGateway?: MastraAgentCatalogMcpServer
  readonly vault?: SpecVaultManager
  readonly close: () => Promise<void>
}

async function openOrInitVault(rawDir: string): Promise<SpecVaultManager> {
  const resolved = resolve(rawDir)
  const isDotVault = basename(resolved) === '.spec-vault'
  const workspaceDir = isDotVault ? dirname(resolved) : resolved
  const vaultDir = isDotVault ? resolved : join(resolved, '.spec-vault')
  if (existsSync(join(vaultDir, 'config.json'))) {
    return openSpecVault({ workspaceDir, vaultDir })
  }
  return initSpecVault({ workspaceDir, vaultDir })
}

export async function startUnifiedAuthGatewayServer(
  options: StartUnifiedAuthGatewayOptions,
): Promise<RunningUnifiedAuthGateway> {
  const routes: GatewayRouteBinding[] = []
  const mountedSurfaces: string[] = ['gateway']
  const cleanups: Array<() => Promise<void> | void> = []

  let vault = options.vault
  let ownsVault = false
  if (!vault && options.vaultDir) {
    vault = await openOrInitVault(options.vaultDir)
    ownsVault = true
  }
  if (vault) {
    const vaultHandler = createSpecVaultHttpHandler(vault.store, { auth: options.auth })
    routes.push({
      id: 'spec-vault-sync',
      pathPrefix: '/v1/vault',
      surface: 'vault',
      stripAuthHeaders: false,
      forwardPrincipalHeaders: true,
      handler: (req) => vaultHandler(req),
    })
    mountedSurfaces.push('vault')
    if (ownsVault) {
      cleanups.push(() => vault!.close())
    }
  }

  let mcpGateway = options.mcpGateway
  let ownsMcp = false
  if (!mcpGateway && options.enableMcp !== false) {
    const catalog =
      options.catalog ??
      (await loadAgentCatalog({
        catalogDir: options.catalogDir ?? AGENT_CATALOG_DIR,
      }))
    mcpGateway = createMastraMcpGateway({
      catalog,
      auth: options.auth,
      ...(options.mcpModel ? { model: options.mcpModel } : {}),
    })
    ownsMcp = true
  }
  if (mcpGateway) {
    const mcpFetch = mcpGateway.createFetchHandler({ httpPath: '/mcp' })
    routes.push({
      id: 'mastra-mcp-2026-07-28',
      pathPrefix: '/mcp',
      surface: 'mcp',
      methods: ['POST', 'DELETE'],
      stripAuthHeaders: true,
      forwardPrincipalHeaders: true,
      handler: (req, ctx) =>
        mcpFetch(req, {
          ...(ctx.principal ? { principal: ctx.principal } : {}),
          ...(ctx.tenant ? { tenant: ctx.tenant } : {}),
        }),
    })
    mountedSurfaces.push('mcp')
    if (ownsMcp) {
      cleanups.push(() => mcpGateway!.close())
    }
  }

  if (options.enableStudio !== false) {
    const studioStorage =
      options.studioStorage ??
      (options.storagePath ? createStudioStorage({ storagePath: options.storagePath }) : undefined)
    if (studioStorage) {
      await studioStorage.init()
      if (!options.studioStorage) {
        cleanups.push(() => studioStorage.close())
      }
    }
    const runtime =
      options.runtime ??
      createSpecOpsStudioRuntime({
        ...(studioStorage ? { storage: studioStorage.mastraStore, studioStorage } : {}),
      })
    if (!options.runtime) {
      cleanups.push(() => runtime.dispose())
    }
    const procedureRuntime =
      options.procedureRuntime ??
      createSlotFillingProcedureRuntime({
        defaultQualityMode: runtime.qualityMode,
        workspaceDirs: runtime.getWorkspaceDirMap(),
        ...(studioStorage ? { storage: studioStorage.mastraStore, studioStorage } : {}),
      })
    if (!options.procedureRuntime) {
      cleanups.push(() => procedureRuntime.dispose())
    }
    const dagRuntime =
      options.dagRuntime ??
      createProcedureDagRuntime({
        defaultQualityMode: runtime.qualityMode,
        workspaceDirs: runtime.getWorkspaceDirMap(),
        ...(studioStorage ? { storage: studioStorage.mastraStore, studioStorage } : {}),
        ...(vault ? { vault } : {}),
      })
    if (!options.dagRuntime) {
      cleanups.push(() => dagRuntime.dispose())
    }
    const studioFetch = createStudioFetchHandler(runtime, {
      procedureRuntime,
      dagRuntime,
      ...(studioStorage ? { storage: studioStorage.mastraStore, studioStorage } : {}),
      ...(vault ? { vault } : {}),
      auth: options.auth,
    })

    routes.push({
      id: 'studio-api',
      pathPrefix: '/api/studio',
      surface: 'studio',
      stripAuthHeaders: true,
      forwardPrincipalHeaders: true,
      handler: (req, ctx) =>
        studioFetch(req, {
          ...(ctx.principal ? { principal: ctx.principal } : {}),
          ...(ctx.tenant ? { tenant: ctx.tenant } : {}),
        }),
    })
    mountedSurfaces.push('studio')
  }

  if (options.fsRootDir) {
    const authFs = createAuthenticatedFilesystem({
      rootDir: options.fsRootDir,
      engine: options.auth,
      defaultWorkspacePolicy: options.fsDefaultWorkspacePolicy,
      aspects: options.fsAspects,
    })
    const fsHandler = createAuthenticatedFilesystemHttpHandler(authFs)
    routes.push({
      id: 'authenticated-filesystem',
      pathPrefix: '/v1/fs',
      surface: 'filesystem',
      stripPrefix: true,
      stripAuthHeaders: true,
      forwardPrincipalHeaders: true,
      handler: fsHandler,
    })
    mountedSurfaces.push('filesystem')
  }

  if (options.enableCliSurface) {
    const cliHandler = createAuthenticatedCliHttpHandler({
      engine: options.auth,
      customBinaries: options.cliCustomBinaries,
      defaultCwd: options.cliDefaultCwd,
      attenuateChildToken: options.cliAttenuateChildToken,
      aspects: options.cliAspects,
    })
    routes.push({
      id: 'authenticated-cli',
      pathPrefix: '/v1/cli',
      surface: 'cli',
      methods: ['POST'],
      stripPrefix: true,
      stripAuthHeaders: true,
      forwardPrincipalHeaders: true,
      handler: cliHandler,
    })
    mountedSurfaces.push('cli')
  }

  if (options.extraRoutes?.length) {
    routes.push(...options.extraRoutes)
  }

  const gateway = createAuthGateway({
    engine: options.auth,
    routes,
    gatewayId: options.gatewayId ?? 'oa-unified-gateway',
    rateLimit: options.rateLimit,
    aspects: options.aspects,
  })

  const nodeServer = await createAuthGatewayNodeServer(gateway, {
    host: options.host ?? '127.0.0.1',
    port: options.port ?? 0,
    maxBodyBytes: options.maxBodyBytes,
  })

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await nodeServer.close()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await Promise.resolve(fn()).catch(() => undefined)
    }
  }

  return {
    url: nodeServer.url,
    host: nodeServer.host,
    port: nodeServer.port,
    gateway,
    nodeServer,
    mountedSurfaces,
    activeAspects: gateway.aspects,
    ...(mcpGateway ? { mcpGateway } : {}),
    ...(vault ? { vault } : {}),
    close,
  }
}

export interface UnifiedGatewayCliArgs {
  readonly host: string
  readonly port: number
  readonly authEnv?: string
  readonly authSecretEnv?: string
  readonly authPolicy?: string
  readonly storagePath?: string
  readonly vaultDir?: string
  readonly fsRootDir?: string
  readonly catalogDir?: string
  readonly enableCli: boolean
  readonly mockMode?: MastraMcpMockMode
  readonly rateLimitMax?: number
  readonly rateLimitWindowMs?: number
  readonly help?: boolean
}

const VALID_MOCK_MODES = new Set<MastraMcpMockMode>(['valid-review', 'invalid-review'])

export function formatUnifiedGatewayUsage(): string {
  return [
    'Usage: gateway:serve [options]',
    '',
    'Mounts Studio (/api/studio), MCP 2026-07-28 (/mcp), Spec Vault (/v1/vault),',
    'Authenticated Filesystem (/v1/fs), and Authenticated CLI (/v1/cli) behind one Auth Gateway.',
    '',
    'Auth Options (at least one required — fail-closed):',
    '  --auth-env <ENV>            Static Bearer token env variable',
    '  --auth-secret-env <ENV>     HMAC-SHA256 signing secret env for oa1.* tokens',
    '  --auth-policy <file>        oa-auth-policy/v1 JSON policy file',
    '',
    'Server & Surface Options:',
    '  --host <host>               Bind host (default: 127.0.0.1)',
    '  --port <0..65535>           Bind port (default: 8795)',
    '  --storage-path <file>       Persistent SQLite path for Studio HITL runs',
    '  --vault-dir <dir>           Mount Spec Vault at /v1/vault',
    '  --fs-root <dir>             Mount Authenticated Filesystem at /v1/fs',
    '  --catalog-dir <dir>         Agent catalog directory for /mcp',
    '  --enable-cli                Mount Authenticated CLI runner at /v1/cli/exec',
    '  --mock-mode <mode>          valid-review | invalid-review (offline MCP mock)',
    '  --rate-limit-max <n>        Max requests per principal per window',
    '  --rate-limit-window-ms <ms> Rate-limit sliding window ms (default: 60000)',
    '  -h, --help                  Show this help message',
  ].join('\n')
}

export function parseUnifiedGatewayCliArgs(argv: readonly string[]): UnifiedGatewayCliArgs {
  let host = '127.0.0.1'
  let port = 8795
  let authEnv: string | undefined
  let authSecretEnv: string | undefined
  let authPolicy: string | undefined
  let storagePath: string | undefined
  let vaultDir: string | undefined
  let fsRootDir: string | undefined
  let catalogDir: string | undefined
  let enableCli = false
  let mockMode: MastraMcpMockMode | undefined
  let rateLimitMax: number | undefined
  let rateLimitWindowMs: number | undefined
  let help = false

  const readVal = (idx: number, flag: string): { value: string; nextIdx: number } => {
    const raw = argv[idx] ?? ''
    const eq = raw.indexOf('=')
    if (eq >= 0) {
      const value = raw.slice(eq + 1)
      if (!value) throw new Error(`Flag '${flag}' requires a non-empty value.`)
      return { value, nextIdx: idx }
    }
    const next = argv[idx + 1]
    if (!next || next.startsWith('-')) {
      throw new Error(`Flag '${flag}' requires a value.`)
    }
    return { value: next, nextIdx: idx + 1 }
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--') continue
    if (arg === '-h' || arg === '--help') {
      help = true
    } else if (arg === '--enable-cli') {
      enableCli = true
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      const r = readVal(i, '--host')
      host = r.value
      i = r.nextIdx
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const r = readVal(i, '--port')
      const n = Number(r.value)
      if (!Number.isInteger(n) || n < 0 || n > 65_535) {
        throw new Error(`Invalid --port '${r.value}': expected integer in 0..65535.`)
      }
      port = n
      i = r.nextIdx
    } else if (arg === '--auth-env' || arg.startsWith('--auth-env=')) {
      const r = readVal(i, '--auth-env')
      authEnv = r.value
      i = r.nextIdx
    } else if (arg === '--auth-secret-env' || arg.startsWith('--auth-secret-env=')) {
      const r = readVal(i, '--auth-secret-env')
      authSecretEnv = r.value
      i = r.nextIdx
    } else if (arg === '--auth-policy' || arg.startsWith('--auth-policy=')) {
      const r = readVal(i, '--auth-policy')
      authPolicy = r.value
      i = r.nextIdx
    } else if (arg === '--storage-path' || arg.startsWith('--storage-path=')) {
      const r = readVal(i, '--storage-path')
      storagePath = r.value
      i = r.nextIdx
    } else if (arg === '--vault-dir' || arg.startsWith('--vault-dir=')) {
      const r = readVal(i, '--vault-dir')
      vaultDir = r.value
      i = r.nextIdx
    } else if (arg === '--fs-root' || arg.startsWith('--fs-root=')) {
      const r = readVal(i, '--fs-root')
      fsRootDir = r.value
      i = r.nextIdx
    } else if (arg === '--catalog-dir' || arg.startsWith('--catalog-dir=')) {
      const r = readVal(i, '--catalog-dir')
      catalogDir = r.value
      i = r.nextIdx
    } else if (arg === '--mock-mode' || arg.startsWith('--mock-mode=')) {
      const r = readVal(i, '--mock-mode')
      if (!VALID_MOCK_MODES.has(r.value as MastraMcpMockMode)) {
        throw new Error(`Invalid --mock-mode '${r.value}'. Expected valid-review | invalid-review.`)
      }
      mockMode = r.value as MastraMcpMockMode
      i = r.nextIdx
    } else if (arg === '--rate-limit-max' || arg.startsWith('--rate-limit-max=')) {
      const r = readVal(i, '--rate-limit-max')
      const n = Number(r.value)
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --rate-limit-max '${r.value}': expected positive integer.`)
      }
      rateLimitMax = n
      i = r.nextIdx
    } else if (arg === '--rate-limit-window-ms' || arg.startsWith('--rate-limit-window-ms=')) {
      const r = readVal(i, '--rate-limit-window-ms')
      const n = Number(r.value)
      if (!Number.isInteger(n) || n < 100) {
        throw new Error(`Invalid --rate-limit-window-ms '${r.value}': expected integer >= 100.`)
      }
      rateLimitWindowMs = n
      i = r.nextIdx
    } else {
      throw new Error(`Unknown CLI argument '${arg}'. Run with --help for usage.`)
    }
  }

  return {
    host,
    port,
    enableCli,
    ...(authEnv ? { authEnv } : {}),
    ...(authSecretEnv ? { authSecretEnv } : {}),
    ...(authPolicy ? { authPolicy } : {}),
    ...(storagePath ? { storagePath } : {}),
    ...(vaultDir ? { vaultDir } : {}),
    ...(fsRootDir ? { fsRootDir } : {}),
    ...(catalogDir ? { catalogDir } : {}),
    ...(mockMode ? { mockMode } : {}),
    ...(rateLimitMax !== undefined ? { rateLimitMax } : {}),
    ...(rateLimitWindowMs !== undefined ? { rateLimitWindowMs } : {}),
    ...(help ? { help: true } : {}),
  }
}

export async function runUnifiedGatewayCli(argv: readonly string[]): Promise<void> {
  const args = parseUnifiedGatewayCliArgs(argv)
  if (args.help) {
    process.stderr.write(`${formatUnifiedGatewayUsage()}\n`)
    return
  }

  const auth = createAuthEngineFromCliFlags({
    authEnvVar: args.authEnv,
    authSecretEnvVar: args.authSecretEnv,
    authPolicyPath: args.authPolicy,
  })
  if (!auth) {
    throw new Error(
      'Refusing to start unified gateway without authentication (fail-closed). Provide --auth-env, --auth-secret-env, or --auth-policy.',
    )
  }

  const env = loadEvalEnvironment({ requireOpenAi: false })
  const telemetry = initLangfuseTelemetry(env)
  let mcpModel: MastraModelConfig | undefined
  if (args.mockMode) {
    mcpModel = createMockModelForMcpMode(args.mockMode)
  } else if (env.openaiApiKey) {
    const decision = resolveModelLadder({ stage: 'architecture-design', qualityOverride: 'balanced' })
    mcpModel = createVercelOpenAiModel({
      apiKey: env.openaiApiKey,
      baseUrl: env.openaiBaseUrl,
      model: decision.primaryModel,
    }) as unknown as MastraModelConfig
  }

  const studioStorage = args.storagePath
    ? createStudioStorage({ storagePath: args.storagePath })
    : undefined
  const runtime = createSpecOpsStudioRuntime({
    env,
    telemetry,
    defaultQualityMode: 'cost-first',
    ...(studioStorage ? { studioStorage } : {}),
  })

  const running = await startUnifiedAuthGatewayServer({
    auth,
    host: args.host,
    port: args.port,
    runtime,
    ...(studioStorage ? { studioStorage } : {}),
    ...(args.vaultDir ? { vaultDir: args.vaultDir } : {}),
    ...(args.fsRootDir ? { fsRootDir: args.fsRootDir } : {}),
    ...(args.catalogDir ? { catalogDir: args.catalogDir } : {}),
    ...(mcpModel ? { mcpModel } : {}),
    enableCliSurface: args.enableCli,
    ...(args.rateLimitMax !== undefined
      ? {
          rateLimit: {
            maxRequests: args.rateLimitMax,
            windowMs: args.rateLimitWindowMs ?? 60_000,
          },
        }
      : {}),
  })

  process.stderr.write(
    `[unified-gateway] Listening on ${running.url} (surfaces=[${running.mountedSurfaces.join(',')}], mode=${auth.mode})\n`,
  )

  await new Promise<void>((resolveStop) => {
    let stopping = false
    const stop = (signal: string) => {
      if (stopping) return
      stopping = true
      process.stderr.write(`[unified-gateway] Received ${signal}, shutting down...\n`)
      process.off('SIGINT', onSigInt)
      process.off('SIGTERM', onSigTerm)
      void running
        .close()
        .catch((err) => {
          process.stderr.write(`[unified-gateway] Shutdown error: ${String(err)}\n`)
          process.exitCode = 1
        })
        .finally(resolveStop)
    }
    const onSigInt = () => stop('SIGINT')
    const onSigTerm = () => stop('SIGTERM')
    process.once('SIGINT', onSigInt)
    process.once('SIGTERM', onSigTerm)
  })
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(entry) === fileURLToPath(import.meta.url)
  }
}

if (isExecutedDirectly()) {
  runUnifiedGatewayCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(
      `[unified-gateway] fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    process.exitCode = 1
  })
}
