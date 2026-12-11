/**
 * Authenticated & Path-ACL Guarded Filesystem Facade (`createAuthenticatedFilesystem`)
 * + Mountable HTTP Filesystem Handler (`createAuthenticatedFilesystemHttpHandler`).
 *
 * Security invariants:
 *   1. Every operation requires a verified credential (or pre-authenticated `AuthPrincipal`)
 *      authorized against `AuthEngine` (`surface: 'filesystem'`, `fs:read|write|delete|list|scan`).
 *   2. Canonical symlink-aware root confinement: resolves realpath of existing target or closest
 *      existing ancestor to defeat both `..` traversal AND symlink escapes outside `rootDir`.
 *   3. Enforces Zero-Root-Pollution on writes/deletes when `enforceZeroRootPollution` is enabled.
 *   4. Enforces principal `filesystem.allowPaths`, `denyPaths` (deny precedence), `operations`,
 *      `workspacePolicy` (`read-only` rejects mutations), `maxReadBytes`, and `maxWriteBytes`.
 */

import { existsSync, realpathSync } from 'node:fs'
import {
  appendFile as fsAppendFile,
  mkdir as fsMkdir,
  readdir as fsReaddir,
  readFile as fsReadFile,
  rm as fsRm,
  stat as fsStat,
  writeFile as fsWriteFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import {
  AOP_ORDER,
  type AopAspect,
  AopRateLimitError,
  AopTimeoutError,
  composeAspects,
  createAspectWeaver,
} from '@oa-sdk/auth-gateway/aop'
import {
  scanWorkspace,
  verifyWorkspaceAgainstManifest,
  type ScanWorkspaceOptions,
  type ScanWorkspaceResult,
  type VerifyWorkspaceOptions,
  type WorkspaceScanManifest,
  type WorkspaceVerifyReport,
} from '../scanner.js'
import { assertSafeArtifactIsolationPath } from '../transports.js'
import {
  type AuthCredential,
  type AuthEngine,
  AuthError,
  type AuthFilesystemOperation,
  type AuthPrincipal,
  type AuthWorkspacePolicyLevel,
  extractCredentialFromHeaders,
  getJoinPointPrincipal,
  setJoinPointPrincipal,
} from '@oa-sdk/auth-gateway/auth'
import type { GatewayDispatchContext, GatewayRouteHandler } from '@oa-sdk/auth-gateway/gateway'

const Utf8TextZodSchema = z.string()
const FsWriteBodyZodSchema = z.object({
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']).optional(),
  createParents: z.boolean().optional(),
})

export interface FilesystemAspectMeta extends Record<string, unknown> {
  readonly operation: AuthFilesystemOperation
  readonly relPath: string
  readonly auth: FsAuthContext
  readonly bytes?: number | undefined
  absPath?: string | undefined
  normalizedRel?: string | undefined
}

export type FilesystemAspect = AopAspect<unknown, unknown, FilesystemAspectMeta>

export interface AuthenticatedFilesystemOptions {
  readonly rootDir: string
  readonly engine: AuthEngine
  readonly tenant?: string | undefined
  readonly defaultWorkspacePolicy?: AuthWorkspacePolicyLevel | undefined
  /** When true (default), blocks writes/deletes directly into protected repo roots (`novel-engine-ts`, `google-tools`). */
  readonly enforceZeroRootPollution?: boolean | undefined
  readonly extraProtectedRoots?: readonly string[] | undefined
  /** Optional AOP Aspects (e.g. telemetry, rate-limiting, audit) woven around every filesystem operation. */
  readonly aspects?: readonly FilesystemAspect[] | undefined
}

export interface FsAuthContext {
  readonly credential?: AuthCredential | null | undefined
  readonly principal?: AuthPrincipal | undefined
  readonly tenant?: string | undefined
}

export interface AuthenticatedFsStat {
  readonly relPath: string
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly size: number
  readonly mtimeMs: number
}

export interface AuthenticatedFsDirEntry {
  readonly name: string
  readonly relPath: string
  readonly isFile: boolean
  readonly isDirectory: boolean
}

export interface AuthenticatedFilesystem {
  readonly rootDir: string
  readonly canonicalRootDir: string
  readonly engine: AuthEngine
  resolveAuthorizedPath(
    relPath: string,
    operation: AuthFilesystemOperation,
    auth: FsAuthContext,
    extra?: { readonly bytes?: number | undefined },
  ): Promise<{ readonly absPath: string; readonly relPath: string; readonly principal: AuthPrincipal }>
  readFile(relPath: string, auth: FsAuthContext): Promise<Uint8Array>
  readTextFile(relPath: string, auth: FsAuthContext): Promise<string>
  writeFile(
    relPath: string,
    data: Uint8Array | string,
    auth: FsAuthContext,
    options?: { readonly createParents?: boolean | undefined },
  ): Promise<{ readonly relPath: string; readonly bytesWritten: number }>
  writeTextFile(
    relPath: string,
    text: string,
    auth: FsAuthContext,
    options?: { readonly createParents?: boolean | undefined },
  ): Promise<{ readonly relPath: string; readonly bytesWritten: number }>
  appendFile(relPath: string, data: Uint8Array | string, auth: FsAuthContext): Promise<void>
  deleteFile(relPath: string, auth: FsAuthContext, options?: { readonly recursive?: boolean | undefined }): Promise<void>
  mkdir(relPath: string, auth: FsAuthContext): Promise<void>
  readdir(relPath: string, auth: FsAuthContext): Promise<readonly AuthenticatedFsDirEntry[]>
  stat(relPath: string, auth: FsAuthContext): Promise<AuthenticatedFsStat>
  scan(
    auth: FsAuthContext,
    options?: Omit<ScanWorkspaceOptions, 'workspaceDir'>,
  ): Promise<ScanWorkspaceResult>
  verify(
    baseline: WorkspaceScanManifest,
    auth: FsAuthContext,
    options?: Omit<VerifyWorkspaceOptions, 'workspaceDir' | 'baseline'>,
  ): Promise<WorkspaceVerifyReport>
}

function canonicalizeWithinRoot(
  canonicalRoot: string,
  requestedRelPath: string,
): { readonly absPath: string; readonly relPath: string } {
  const cleaned = requestedRelPath.replace(/\\/g, '/').trim()
  if (cleaned.includes('\0')) {
    throw new AuthError({
      code: 'PATH_DENIED',
      message: 'Null byte is forbidden in filesystem path.',
      surface: 'filesystem',
    })
  }
  if (isAbsolute(cleaned) || cleaned.startsWith('/')) {
    throw new AuthError({
      code: 'PATH_DENIED',
      message: `Absolute filesystem path '${requestedRelPath}' is forbidden; use root-relative paths.`,
      surface: 'filesystem',
    })
  }

  const candidateAbs = resolve(canonicalRoot, cleaned || '.')
  const lexicalRel = relative(canonicalRoot, candidateAbs).replace(/\\/g, '/')
  if (lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
    throw new AuthError({
      code: 'PATH_DENIED',
      message: `Path traversal outside workspace root refused: '${requestedRelPath}'.`,
      surface: 'filesystem',
    })
  }

  // Symlink escape guard: walk up to the nearest existing ancestor and verify its realpath is inside canonicalRoot
  let probe = candidateAbs
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe)
    const realRel = relative(canonicalRoot, realProbe).replace(/\\/g, '/')
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new AuthError({
        code: 'PATH_DENIED',
        message: `Symlink escape outside workspace root refused: '${requestedRelPath}'.`,
        surface: 'filesystem',
      })
    }
    const suffix = relative(probe, candidateAbs)
    const finalAbs = suffix ? join(realProbe, suffix) : realProbe
    const finalRel = relative(canonicalRoot, finalAbs).replace(/\\/g, '/')
    if (finalRel.startsWith('..') || isAbsolute(finalRel)) {
      throw new AuthError({
        code: 'PATH_DENIED',
        message: `Resolved canonical path escaped workspace root: '${requestedRelPath}'.`,
        surface: 'filesystem',
      })
    }
    return { absPath: finalAbs, relPath: finalRel === '' ? '.' : finalRel }
  }

  return { absPath: candidateAbs, relPath: lexicalRel === '' ? '.' : lexicalRel }
}

function requiredScopeForFsOperation(op: AuthFilesystemOperation): string {
  switch (op) {
    case 'read':
      return 'fs:read'
    case 'write':
      return 'fs:write'
    case 'delete':
      return 'fs:delete'
    case 'list':
      return 'fs:list'
    case 'scan':
      return 'fs:scan'
  }
}

export function createAuthenticatedFilesystem(
  options: AuthenticatedFilesystemOptions,
): AuthenticatedFilesystem {
  const absRoot = resolve(options.rootDir)
  const canonicalRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot
  const enforceZeroRootPollution = options.enforceZeroRootPollution ?? true
  const encoder = new TextEncoder()
  const decoder = new TextDecoder('utf-8', { fatal: false })

  const authorizeOp = async (
    relPath: string,
    operation: AuthFilesystemOperation,
    auth: FsAuthContext,
    extra?: { readonly bytes?: number | undefined },
  ): Promise<{ readonly absPath: string; readonly relPath: string; readonly principal: AuthPrincipal }> => {
    const { absPath, relPath: normalizedRel } = canonicalizeWithinRoot(canonicalRoot, relPath)
    const requiredScope = requiredScopeForFsOperation(operation)
    const request = {
      surface: 'filesystem' as const,
      action: `fs:${operation}`,
      requiredScopes: [requiredScope],
      ...(auth.tenant ?? options.tenant ? { tenant: auth.tenant ?? options.tenant } : {}),
      resource: normalizedRel,
      filesystem: {
        operation,
        relPath: normalizedRel,
        ...(extra?.bytes !== undefined ? { bytes: extra.bytes } : {}),
        ...(options.defaultWorkspacePolicy
          ? { requestedWorkspacePolicy: options.defaultWorkspacePolicy }
          : {}),
      },
    }

    let principal: AuthPrincipal
    if (auth.principal) {
      const decision = await options.engine.authorizePrincipal(auth.principal, request)
      if (!decision.allowed || !decision.principal) {
        throw new AuthError({
          code: decision.code ?? 'PATH_DENIED',
          message: decision.reason ?? `Filesystem ${operation} denied.`,
          httpStatus: decision.httpStatus === 200 ? 403 : decision.httpStatus,
          surface: 'filesystem',
          requiredScopes: [requiredScope],
        })
      }
      principal = decision.principal
    } else {
      principal = await options.engine.assertAuthorized(auth.credential, request)
    }

    if (
      (operation === 'write' || operation === 'delete') &&
      options.defaultWorkspacePolicy === 'read-only'
    ) {
      throw new AuthError({
        code: 'WORKSPACE_POLICY_EXCEEDED',
        message: `Filesystem instance is configured read-only; '${operation}' refused.`,
        surface: 'filesystem',
      })
    }

    if ((operation === 'write' || operation === 'delete') && enforceZeroRootPollution) {
      assertSafeArtifactIsolationPath(absPath, options.extraProtectedRoots)
    }

    return { absPath, relPath: normalizedRel, principal }
  }

  const fsAuthAspect: FilesystemAspect = {
    id: 'filesystem:auth',
    description: 'Canonical root confinement, symlink guard, scope/path ACL, and Zero-Root-Pollution enforcement',
    order: AOP_ORDER.AUTH,
    failOpen: false,
    async before(jp) {
      const resolved = await authorizeOp(
        jp.meta.relPath,
        jp.meta.operation,
        jp.meta.auth,
        jp.meta.bytes !== undefined ? { bytes: jp.meta.bytes } : undefined,
      )
      jp.meta.absPath = resolved.absPath
      jp.meta.normalizedRel = resolved.relPath
      setJoinPointPrincipal(jp, resolved.principal)
    },
  }

  const weaver = createAspectWeaver<unknown, unknown, FilesystemAspectMeta>(
    composeAspects(fsAuthAspect, options.aspects),
  )

  const runFsOp = async <TResult>(
    relPath: string,
    operation: AuthFilesystemOperation,
    auth: FsAuthContext,
    target: (ctx: {
      readonly absPath: string
      readonly relPath: string
      readonly principal: AuthPrincipal
    }) => Promise<TResult>,
    extra?: { readonly bytes?: number | undefined; readonly input?: unknown },
  ): Promise<TResult> => {
    const tenant = auth.tenant ?? options.tenant
    const result = await weaver.invoke(
      {
        surface: 'filesystem',
        operation,
        resource: relPath,
        ...(tenant ? { tenant } : {}),
        input: extra?.input ?? relPath,
        meta: {
          operation,
          relPath,
          auth,
          ...(extra?.bytes !== undefined ? { bytes: extra.bytes } : {}),
        },
      },
      async (jp) => {
        const principal = getJoinPointPrincipal(jp)
        if (!principal || !jp.meta.absPath || !jp.meta.normalizedRel) {
          throw new AuthError({
            code: 'UNAUTHENTICATED',
            message: `Filesystem '${operation}' missing verified principal context.`,
            surface: 'filesystem',
          })
        }
        return await target({
          absPath: jp.meta.absPath,
          relPath: jp.meta.normalizedRel,
          principal,
        })
      },
    )
    return result as TResult
  }

  return {
    rootDir: absRoot,
    canonicalRootDir: canonicalRoot,
    engine: options.engine,
    resolveAuthorizedPath: authorizeOp,

    async readFile(relPath, auth) {
      return runFsOp(relPath, 'read', auth, async ({ absPath }) => {
        const info = await fsStat(absPath)
        // Re-check byte limit if principal restricts maxReadBytes
        await authorizeOp(relPath, 'read', auth, { bytes: info.size })
        const buf = await fsReadFile(absPath)
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      })
    },

    async readTextFile(relPath, auth) {
      const bytes = await this.readFile(relPath, auth)
      return Utf8TextZodSchema.parse(decoder.decode(bytes))
    },

    async writeFile(relPath, data, auth, writeOpts) {
      const bytes = typeof data === 'string' ? encoder.encode(data) : data
      return runFsOp(
        relPath,
        'write',
        auth,
        async ({ absPath, relPath: normalizedRel }) => {
          if (writeOpts?.createParents !== false) {
            await fsMkdir(dirname(absPath), { recursive: true })
          }
          await fsWriteFile(absPath, bytes)
          return { relPath: normalizedRel, bytesWritten: bytes.byteLength }
        },
        { bytes: bytes.byteLength },
      )
    },

    async writeTextFile(relPath, text, auth, writeOpts) {
      return this.writeFile(relPath, text, auth, writeOpts)
    },

    async appendFile(relPath, data, auth) {
      const bytes = typeof data === 'string' ? encoder.encode(data) : data
      await runFsOp(
        relPath,
        'write',
        auth,
        async ({ absPath }) => {
          await fsMkdir(dirname(absPath), { recursive: true })
          await fsAppendFile(absPath, bytes)
        },
        { bytes: bytes.byteLength },
      )
    },

    async deleteFile(relPath, auth, delOpts) {
      await runFsOp(relPath, 'delete', auth, async ({ absPath, relPath: normalizedRel }) => {
        if (normalizedRel === '.') {
          throw new AuthError({
            code: 'PATH_DENIED',
            message: 'Refusing to delete workspace root directory.',
            surface: 'filesystem',
          })
        }
        await fsRm(absPath, { recursive: Boolean(delOpts?.recursive), force: false })
      })
    },

    async mkdir(relPath, auth) {
      await runFsOp(relPath, 'write', auth, async ({ absPath }) => {
        await fsMkdir(absPath, { recursive: true })
      })
    },

    async readdir(relPath, auth) {
      return runFsOp(relPath || '.', 'list', auth, async ({ absPath, relPath: baseRel }) => {
        const entries = await fsReaddir(absPath, { withFileTypes: true })
        return entries
          .map((e) => ({
            name: e.name,
            relPath: baseRel === '.' ? e.name : `${baseRel}/${e.name}`,
            isFile: e.isFile(),
            isDirectory: e.isDirectory(),
          }))
          .sort((a, b) => a.name.localeCompare(b.name))
      })
    },

    async stat(relPath, auth) {
      return runFsOp(relPath, 'read', auth, async ({ absPath, relPath: normalizedRel }) => {
        const info = await fsStat(absPath)
        return {
          relPath: normalizedRel,
          isFile: info.isFile(),
          isDirectory: info.isDirectory(),
          size: info.size,
          mtimeMs: info.mtimeMs,
        }
      })
    },

    async scan(auth, scanOpts) {
      return runFsOp('.', 'scan', auth, async ({ principal }) => {
        const include = [...(scanOpts?.include ?? []), ...(principal.filesystem?.allowPaths ?? [])]
        const exclude = [...(scanOpts?.exclude ?? []), ...(principal.filesystem?.denyPaths ?? [])]
        return scanWorkspace({
          ...scanOpts,
          workspaceDir: canonicalRoot,
          ...(include.length > 0 ? { include } : {}),
          ...(exclude.length > 0 ? { exclude } : {}),
        })
      })
    },

    async verify(baseline, auth, verifyOpts) {
      return runFsOp('.', 'scan', auth, async ({ principal }) => {
        const include = [...(verifyOpts?.include ?? []), ...(principal.filesystem?.allowPaths ?? [])]
        const exclude = [...(verifyOpts?.exclude ?? []), ...(principal.filesystem?.denyPaths ?? [])]
        return verifyWorkspaceAgainstManifest({
          ...verifyOpts,
          workspaceDir: canonicalRoot,
          baseline,
          ...(include.length > 0 ? { include } : {}),
          ...(exclude.length > 0 ? { exclude } : {}),
        })
      })
    },
  }
}

function fsHttpJson(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/**
 * Exposes an `AuthenticatedFilesystem` as a Web-Standard HTTP handler mountable directly
 * into `createAuthGateway` (e.g. `pathPrefix: '/v1/fs'`, `stripPrefix: true`):
 *   - `GET /list?path=<rel>`     -> `readdir` (`fs:list`)
 *   - `GET /stat?path=<rel>`     -> `stat` (`fs:read`)
 *   - `GET /file?path=<rel>`     -> `readTextFile` (`fs:read`)
 *   - `PUT /file?path=<rel>`     -> `writeTextFile` / base64 `writeFile` (`fs:write`)
 *   - `DELETE /file?path=<rel>`  -> `deleteFile` (`fs:delete`)
 *   - `GET /scan`                -> `scan` (`fs:scan`)
 */
export function createAuthenticatedFilesystemHttpHandler(
  authFs: AuthenticatedFilesystem,
): GatewayRouteHandler {
  return async (request: Request, context?: GatewayDispatchContext): Promise<Response> => {
    const url = context?.url ?? new URL(request.url)
    const credential = extractCredentialFromHeaders(request.headers)
    const authCtx: FsAuthContext = {
      ...(context?.principal ? { principal: context.principal } : { credential }),
      ...(context?.tenant ? { tenant: context.tenant } : {}),
    }

    try {
      if (request.method === 'GET' && url.pathname === '/list') {
        const rel = url.searchParams.get('path') ?? '.'
        const entries = await authFs.readdir(rel, authCtx)
        return fsHttpJson({ ok: true, path: rel, entries })
      }
      if (request.method === 'GET' && url.pathname === '/stat') {
        const rel = url.searchParams.get('path')
        if (!rel) return fsHttpJson({ error: 'MISSING_PATH' }, 400)
        const info = await authFs.stat(rel, authCtx)
        return fsHttpJson({ ok: true, stat: info })
      }
      if (request.method === 'GET' && url.pathname === '/file') {
        const rel = url.searchParams.get('path')
        if (!rel) return fsHttpJson({ error: 'MISSING_PATH' }, 400)
        const content = await authFs.readTextFile(rel, authCtx)
        return fsHttpJson({ ok: true, path: rel, content })
      }
      if (request.method === 'PUT' && url.pathname === '/file') {
        const rel = url.searchParams.get('path')
        if (!rel) return fsHttpJson({ error: 'MISSING_PATH' }, 400)
        const rawText = await request.text()
        const body = FsWriteBodyZodSchema.parse(JSON.parse(rawText))
        const payload =
          body.encoding === 'base64'
            ? new Uint8Array(Buffer.from(body.content, 'base64'))
            : body.content
        const res = await authFs.writeFile(rel, payload, authCtx, {
          createParents: body.createParents,
        })
        return fsHttpJson({ ok: true, ...res }, 200)
      }
      if (request.method === 'DELETE' && url.pathname === '/file') {
        const rel = url.searchParams.get('path')
        if (!rel) return fsHttpJson({ error: 'MISSING_PATH' }, 400)
        await authFs.deleteFile(rel, authCtx)
        return fsHttpJson({ ok: true, deleted: rel }, 200)
      }
      if (request.method === 'GET' && url.pathname === '/scan') {
        const scanRes = await authFs.scan(authCtx)
        return fsHttpJson({ ok: true, manifest: scanRes.manifest, stats: scanRes.manifest.stats })
      }
      return fsHttpJson({ error: 'NOT_FOUND', path: url.pathname }, 404)
    } catch (err) {
      if (err instanceof AuthError) {
        return fsHttpJson(
          {
            error: err.code,
            detail: err.message,
            surface: 'filesystem',
          },
          err.httpStatus,
        )
      }
      if (err instanceof AopRateLimitError) {
        return new Response(
          JSON.stringify({
            error: err.code,
            detail: err.message,
            retryAfterSec: err.retryAfterSec,
            surface: 'filesystem',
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
        return fsHttpJson(
          { error: err.code, detail: err.message, surface: 'filesystem' },
          504,
        )
      }
      if (err instanceof SyntaxError || err instanceof z.ZodError) {
        return fsHttpJson({ error: 'BAD_REQUEST', detail: err.message }, 400)
      }
      const code = (err as { code?: string }).code
      if (code === 'ENOENT') {
        return fsHttpJson({ error: 'ENOENT', detail: 'Target path does not exist.' }, 404)
      }
      return fsHttpJson(
        { error: 'FS_ERROR', detail: err instanceof Error ? err.message : String(err) },
        500,
      )
    }
  }
}
