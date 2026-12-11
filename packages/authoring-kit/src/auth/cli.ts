/**
 * Authoring-Kit CLI Transport Auth Guard & Mountable HTTP CLI Handler.
 * Re-exports policy loader, env engine builder, and invocation authorizer from
 * canonical `@oa-sdk/auth-gateway/node`.
 */

import { z } from 'zod'
import {
  AOP_ORDER,
  type AopAspect,
  AopRateLimitError,
  AopTimeoutError,
  composeAspects,
  createAspectWeaver,
} from '../aop/index.js'
import {
  authorizeCliInvocation,
  createAuthEngineFromCliFlags,
  loadAuthPolicyFile,
  type AuthorizeCliInvocationInput,
  type CreateAuthEngineFromCliFlagsOptions,
} from '@oa-sdk/auth-gateway/node'
import {
  type CliJsonTransportResult,
  type CliTransportBinaryId,
  executeCliJsonTransport,
} from '../transports.js'
import {
  createAttenuationAspect,
  getJoinPointAttenuatedToken,
  getJoinPointPrincipal,
  setJoinPointPrincipal,
} from './aspects.js'
import {
  type AuthCredential,
  type AuthEngine,
  AuthError,
  type AuthPrincipal,
  attachCredentialToEnv,
  DEFAULT_AUTH_ENV_VAR,
  extractCredentialFromHeaders,
} from './core.js'
import type { GatewayDispatchContext, GatewayRouteHandler } from './gateway.js'

export {
  authorizeCliInvocation,
  createAuthEngineFromCliFlags,
  loadAuthPolicyFile,
  type AuthorizeCliInvocationInput,
  type CreateAuthEngineFromCliFlagsOptions,
}

const CliHttpExecBodyZodSchema = z.object({
  binary: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  pinnedMode: z.boolean().optional(),
  failOnHeld: z.boolean().optional(),
  timeoutMs: z.number().int().min(100).max(300_000).optional(),
})

export interface CliAspectMeta extends Record<string, unknown> {
  readonly binary: CliTransportBinaryId
  readonly args: readonly string[]
  readonly cwd?: string | undefined
  envOverrides: Record<string, string | undefined>
}

export type CliAspect = AopAspect<
  ExecuteAuthenticatedCliJsonTransportParams,
  CliJsonTransportResult<Record<string, unknown>> & { readonly principalId: string },
  CliAspectMeta
>

export interface ExecuteAuthenticatedCliJsonTransportParams {
  readonly engine: AuthEngine
  readonly credential?: AuthCredential | null | undefined
  readonly principal?: AuthPrincipal | undefined
  readonly tenant?: string | undefined
  readonly binary: CliTransportBinaryId
  readonly args: readonly string[]
  readonly cwd?: string | undefined
  readonly envOverrides?: Readonly<Record<string, string | undefined>> | undefined
  readonly customBinaries?: Readonly<Record<string, string>> | undefined
  readonly bundlePath?: string | undefined
  readonly pinnedMode?: boolean | undefined
  readonly failOnHeld?: boolean | undefined
  readonly timeoutMs?: number | undefined
  /** When true, mints a short-lived attenuated `oa1.*` token for the child CLI process. */
  readonly attenuateChildToken?: boolean | undefined
  readonly childTokenEnvVar?: string | undefined
  readonly childTokenTtlSec?: number | undefined
  /** Optional custom AOP Aspects (telemetry, rate-limiting, audit) woven around CLI execution. */
  readonly aspects?: readonly CliAspect[] | undefined
}

/**
 * Fail-closed AOP-woven wrapper around `executeCliJsonTransport`:
 *   - Order 20 (`cli:auth`): Authenticates & authorizes caller for `cli:exec:<binary>` + ACL rules.
 *   - Order 40 (`cli:env-sanitize`): Filters `envOverrides` against `principal.cli.allowEnvKeys`.
 *   - Order 50 (`cli:attenuation`): Optionally injects a short-lived attenuated child `oa1.*` token.
 *   - Custom `params.aspects`: User-supplied telemetry, rate-limiting, or policy aspects.
 */
export async function executeAuthenticatedCliJsonTransport<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  params: ExecuteAuthenticatedCliJsonTransportParams,
): Promise<CliJsonTransportResult<T> & { readonly principalId: string }> {
  const builtInAspects: CliAspect[] = [
    {
      id: 'cli:auth',
      description: 'Authenticates and enforces binary/subcommand/arg/cwd ACLs',
      order: AOP_ORDER.AUTH,
      failOpen: false,
      async before(jp) {
        const principal = await authorizeCliInvocation(params.engine, {
          binary: params.binary,
          args: params.args,
          cwd: params.cwd,
          tenant: params.tenant,
          credential: params.credential,
          principal: params.principal,
        })
        setJoinPointPrincipal(jp, principal)
      },
    },
    {
      id: 'cli:env-sanitize',
      description: 'Filters child process envOverrides against principal.cli.allowEnvKeys',
      order: AOP_ORDER.SANITIZE,
      failOpen: false,
      before(jp) {
        const principal = getJoinPointPrincipal(jp)
        if (principal?.cli?.allowEnvKeys && principal.cli.allowEnvKeys.length > 0) {
          const allowedKeys = new Set(principal.cli.allowEnvKeys)
          const clean: Record<string, string | undefined> = {}
          for (const [k, v] of Object.entries(jp.meta.envOverrides)) {
            if (allowedKeys.has(k)) {
              clean[k] = v
            }
          }
          jp.meta.envOverrides = clean
        }
      },
    },
    createAttenuationAspect<
      ExecuteAuthenticatedCliJsonTransportParams,
      CliJsonTransportResult<Record<string, unknown>> & { readonly principalId: string },
      CliAspectMeta
    >({
      id: 'cli:attenuation',
      order: AOP_ORDER.ATTENUATION,
      engine: params.engine,
      shouldAttenuate: () => Boolean(params.attenuateChildToken),
      buildConstraints: () => ({
        surfaces: ['cli'],
        scopes: [`cli:exec:${params.binary}`],
        ...(params.tenant ? { tenants: [params.tenant] } : {}),
        cli: {
          allowBinaries: [params.binary],
          operations: ['exec'],
        },
        ttlSec: params.childTokenTtlSec ?? 60,
      }),
      applyToken: (jp, childToken) => {
        jp.meta.envOverrides = attachCredentialToEnv(
          jp.meta.envOverrides,
          childToken,
          params.childTokenEnvVar ?? DEFAULT_AUTH_ENV_VAR,
        )
      },
    }),
  ]

  const weaver = createAspectWeaver(composeAspects(builtInAspects, params.aspects))
  const resource = `${params.binary} ${params.args.slice(0, 2).join(' ')}`.trim()

  const result = await weaver.invoke(
    {
      surface: 'cli',
      operation: `exec:${params.binary}`,
      resource,
      ...(params.tenant ? { tenant: params.tenant } : {}),
      input: params,
      meta: {
        binary: params.binary,
        args: params.args,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        envOverrides: { ...(params.envOverrides ?? {}) },
      },
    },
    (jp) => {
      const principal = getJoinPointPrincipal(jp)
      if (!principal) {
        throw new AuthError({
          code: 'UNAUTHENTICATED',
          message: `CLI '${params.binary}' invoked without verified principal.`,
          surface: 'cli',
        })
      }
      // Ensure attenuated token is surfaced if set by a custom aspect
      const customAttenuated = getJoinPointAttenuatedToken(jp)
      const effectiveEnv =
        customAttenuated && !jp.meta.envOverrides[params.childTokenEnvVar ?? DEFAULT_AUTH_ENV_VAR]
          ? attachCredentialToEnv(
              jp.meta.envOverrides,
              customAttenuated,
              params.childTokenEnvVar ?? DEFAULT_AUTH_ENV_VAR,
            )
          : jp.meta.envOverrides

      const res = executeCliJsonTransport<T>({
        binary: params.binary,
        args: params.args,
        ...(params.cwd ? { cwd: params.cwd } : {}),
        envOverrides: effectiveEnv,
        ...(params.customBinaries ? { customBinaries: params.customBinaries } : {}),
        ...(params.bundlePath ? { bundlePath: params.bundlePath } : {}),
        ...(params.pinnedMode !== undefined ? { pinnedMode: params.pinnedMode } : {}),
        ...(params.failOnHeld !== undefined ? { failOnHeld: params.failOnHeld } : {}),
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
      })

      return {
        ...res,
        principalId: principal.id,
      }
    },
  )

  return result as CliJsonTransportResult<T> & { readonly principalId: string }
}

function cliHttpJson(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/**
 * Exposes authenticated CLI JSON transport execution as a Web-Standard HTTP handler mountable
 * directly into `createAuthGateway` (e.g. `pathPrefix: '/v1/cli'`, `stripPrefix: true`):
 *   - `POST /exec` with `{ binary, args, cwd?, pinnedMode?, failOnHeld?, timeoutMs? }`
 */
export function createAuthenticatedCliHttpHandler(options: {
  readonly engine: AuthEngine
  readonly customBinaries?: Readonly<Record<string, string>> | undefined
  readonly defaultCwd?: string | undefined
  readonly attenuateChildToken?: boolean | undefined
  readonly aspects?: readonly CliAspect[] | undefined
}): GatewayRouteHandler {
  return async (request: Request, context?: GatewayDispatchContext): Promise<Response> => {
    const url = context?.url ?? new URL(request.url)
    if (request.method !== 'POST' || url.pathname !== '/exec') {
      return cliHttpJson({ error: 'NOT_FOUND', path: url.pathname }, 404)
    }

    try {
      const rawBody = await request.text()
      const parsed = CliHttpExecBodyZodSchema.parse(JSON.parse(rawBody))
      const credential = extractCredentialFromHeaders(request.headers)
      const result = await executeAuthenticatedCliJsonTransport({
        engine: options.engine,
        ...(context?.principal ? { principal: context.principal } : { credential }),
        ...(context?.tenant ? { tenant: context.tenant } : {}),
        binary: parsed.binary,
        args: parsed.args,
        cwd: parsed.cwd ?? options.defaultCwd,
        customBinaries: options.customBinaries,
        pinnedMode: parsed.pinnedMode,
        failOnHeld: parsed.failOnHeld,
        timeoutMs: parsed.timeoutMs,
        attenuateChildToken: options.attenuateChildToken,
        aspects: options.aspects,
      })
      return cliHttpJson(result, result.ok ? 200 : 422)
    } catch (err) {
      if (err instanceof AuthError) {
        return cliHttpJson(
          { error: err.code, detail: err.message, surface: 'cli' },
          err.httpStatus,
        )
      }
      if (err instanceof AopRateLimitError) {
        return new Response(
          JSON.stringify({
            error: err.code,
            detail: err.message,
            retryAfterSec: err.retryAfterSec,
            surface: 'cli',
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'retry-after': String(err.retryAfterSec),
            },
          },
        )
      }
      if (err instanceof AopTimeoutError) {
        return cliHttpJson({ error: err.code, detail: err.message, surface: 'cli' }, 504)
      }
      if (err instanceof SyntaxError || err instanceof z.ZodError) {
        return cliHttpJson({ error: 'BAD_REQUEST', detail: err.message }, 400)
      }
      return cliHttpJson(
        { error: 'CLI_EXEC_ERROR', detail: err instanceof Error ? err.message : String(err) },
        500,
      )
    }
  }
}
