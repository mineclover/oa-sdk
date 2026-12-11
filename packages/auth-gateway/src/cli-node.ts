/**
 * Node CLI Policy File Loader, Env Engine Builder, and Subprocess Invocation Authorizer
 * (`@oa-sdk/auth-gateway/node`).
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import {
  type AuthAuditSink,
  type AuthCredential,
  type AuthEngine,
  AuthError,
  type AuthPolicySpec,
  AuthPolicySpecZodSchema,
  type AuthPrincipal,
  type AuthSurfaceKind,
  type AuthVerifier,
  buildAuthEngineFromPolicy,
  createAuthEngine,
  type StaticTokenEntry,
} from './core.js'

const Utf8StringZodSchema = z.string()

/** Loads and validates an `oa-auth-policy/v1` JSON file from disk. */
export function loadAuthPolicyFile(filePath: string): AuthPolicySpec {
  const absPath = resolve(filePath)
  const raw = Utf8StringZodSchema.parse(readFileSync(absPath, 'utf8'))
  return AuthPolicySpecZodSchema.parse(JSON.parse(raw))
}

export interface CreateAuthEngineFromCliFlagsOptions {
  readonly authPolicyPath?: string | undefined
  readonly authEnvVar?: string | undefined
  readonly authSecretEnvVar?: string | undefined
  readonly signingKeyId?: string | undefined
  readonly staticTokenScopes?: readonly string[] | undefined
  readonly staticTokenSurfaces?: readonly AuthSurfaceKind[] | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly customVerifiers?: readonly AuthVerifier[] | undefined
  readonly auditSink?: AuthAuditSink | undefined
}

/**
 * Builds an `AuthEngine` from CLI flags (`--auth-policy`, `--auth-env`, `--auth-secret-env`).
 * Returns `undefined` ONLY when NONE of the auth flags are specified.
 * Fails closed (throws) if a specified env var is missing/blank or the policy file is invalid.
 */
export function createAuthEngineFromCliFlags(
  options: CreateAuthEngineFromCliFlagsOptions,
): AuthEngine | undefined {
  const env = options.env ?? process.env
  const hasPolicy = Boolean(options.authPolicyPath?.trim())
  const hasAuthEnv = Boolean(options.authEnvVar?.trim())
  const hasSecretEnv = Boolean(options.authSecretEnvVar?.trim())

  if (!hasPolicy && !hasAuthEnv && !hasSecretEnv) {
    return undefined
  }

  let policy: AuthPolicySpec | undefined
  if (hasPolicy) {
    policy = loadAuthPolicyFile(options.authPolicyPath!)
  }

  const extraSigningKeys: Record<string, string> = {}
  if (hasSecretEnv) {
    const varName = options.authSecretEnvVar!.trim()
    const secretVal = env[varName]?.trim()
    if (!secretVal) {
      throw new Error(
        `Refusing to start: --auth-secret-env '${varName}' is unset or blank (fail-closed).`,
      )
    }
    extraSigningKeys[options.signingKeyId ?? 'default'] = secretVal
  }

  const extraStaticTokens: StaticTokenEntry[] = []
  if (hasAuthEnv) {
    const varName = options.authEnvVar!.trim()
    const tokenVal = env[varName]?.trim()
    if (!tokenVal) {
      throw new Error(
        `Refusing to start: --auth-env '${varName}' is unset or blank (fail-closed).`,
      )
    }
    extraStaticTokens.push({
      token: tokenVal,
      scheme: 'bearer',
      principal: {
        id: `env:${varName}`,
        scheme: 'bearer',
        roles: ['service'],
        scopes: options.staticTokenScopes ?? ['*'],
        ...(options.staticTokenSurfaces ? { surfaces: options.staticTokenSurfaces } : {}),
      },
    })
  }

  if (policy) {
    const mergedPolicy: AuthPolicySpec = {
      ...policy,
      signingKeys: [
        ...(policy.signingKeys ?? []),
        ...(hasSecretEnv
          ? [
              {
                kid: options.signingKeyId ?? 'default',
                secretEnv: options.authSecretEnvVar!.trim(),
                active: true,
              },
            ]
          : []),
      ],
      principals: [
        ...(policy.principals ?? []),
        ...(hasAuthEnv
          ? [
              {
                id: `env:${options.authEnvVar!.trim()}`,
                roles: ['service'],
                scopes: [...(options.staticTokenScopes ?? ['*'])],
                ...(options.staticTokenSurfaces
                  ? { surfaces: [...options.staticTokenSurfaces] }
                  : {}),
                tokenEnv: options.authEnvVar!.trim(),
              },
            ]
          : []),
      ],
    }
    return buildAuthEngineFromPolicy({
      policy: mergedPolicy,
      env,
      customVerifiers: options.customVerifiers,
      auditSink: options.auditSink,
      failOnMissingSecrets: true,
    })
  }

  return createAuthEngine({
    signingKeys: extraSigningKeys,
    staticTokens: extraStaticTokens,
    customVerifiers: options.customVerifiers,
    auditSink: options.auditSink,
  })
}

export interface AuthorizeCliInvocationInput {
  readonly binary: string
  readonly args: readonly string[]
  readonly cwd?: string | undefined
  readonly tenant?: string | undefined
  readonly credential?: AuthCredential | null | undefined
  readonly principal?: AuthPrincipal | undefined
}

function canonicalizePrincipalCliCwds(principal: AuthPrincipal): AuthPrincipal {
  if (!principal.cli?.allowCwds || principal.cli.allowCwds.length === 0) {
    return principal
  }
  const canonicalAllowCwds = principal.cli.allowCwds.map((entry) => {
    const abs = resolve(entry)
    return existsSync(abs) ? realpathSync(abs) : abs
  })
  return {
    ...principal,
    cli: {
      ...principal.cli,
      allowCwds: canonicalAllowCwds,
    },
  }
}

/**
 * Authorizes a CLI subprocess invocation against `AuthEngine` (`surface: 'cli'`,
 * scope `cli:exec:<binary>`, plus binary/subcommand/arg-pattern/canonical-cwd ACLs).
 */
export async function authorizeCliInvocation(
  engine: AuthEngine,
  input: AuthorizeCliInvocationInput,
): Promise<AuthPrincipal> {
  const canonicalCwd = input.cwd
    ? existsSync(resolve(input.cwd))
      ? realpathSync(resolve(input.cwd))
      : resolve(input.cwd)
    : undefined

  const request = {
    surface: 'cli' as const,
    action: `cli:exec:${input.binary}`,
    requiredScopes: [`cli:exec:${input.binary}`],
    ...(input.tenant ? { tenant: input.tenant } : {}),
    resource: `${input.binary} ${input.args.slice(0, 2).join(' ')}`.trim(),
    cli: {
      operation: 'exec' as const,
      binary: input.binary,
      args: input.args,
      ...(canonicalCwd ? { cwd: canonicalCwd } : {}),
    },
  }

  let verifiedPrincipal: AuthPrincipal
  if (input.principal) {
    verifiedPrincipal = input.principal
  } else {
    const authRes = await engine.authenticate(input.credential, { surface: 'cli' })
    if (!authRes.allowed || !authRes.principal) {
      throw new AuthError({
        code: authRes.code ?? 'UNAUTHENTICATED',
        message: authRes.reason ?? 'CLI invocation requires authentication.',
        httpStatus: authRes.httpStatus === 200 ? 401 : authRes.httpStatus,
        surface: 'cli',
      })
    }
    verifiedPrincipal = authRes.principal
  }

  const normalizedPrincipal = canonicalizePrincipalCliCwds(verifiedPrincipal)
  const decision = await engine.authorizePrincipal(normalizedPrincipal, request)
  if (!decision.allowed || !decision.principal) {
    throw new AuthError({
      code: decision.code ?? 'BINARY_DENIED',
      message: decision.reason ?? `CLI invocation '${input.binary}' denied.`,
      httpStatus: decision.httpStatus === 200 ? 403 : decision.httpStatus,
      surface: 'cli',
      requiredScopes: [`cli:exec:${input.binary}`],
    })
  }
  return decision.principal
}
