/**
 * Pluggable Adapter Boundary over `@spec-platform/platform-cli` (`spec-platform meta ...`).
 *
 * Isolates all `md-meta` read/write operations behind a crisp interface (`MetaPlatformAdapter`),
 * with:
 *   - `CliMetaPlatformAdapter`: default live wrapper calling `runPlatformMetaCli`
 *   - `CachedCliMetaPlatformAdapter`: read cache (`query`, `headings`, `check`, `graph`,
 *     `showRecipe`) automatically invalidated on any live `set()` or `prose()` mutation
 *     (`dryRun !== true`) or explicit `invalidateWorkspace()`.
 */

import { join, resolve } from 'node:path'
import {
  type CliExecResult,
  type CompiledRecipeGuide,
  runPlatformMetaCli,
} from './recipe-studio.js'

export interface MetaWorkspaceScope {
  readonly workspaceDir: string
  readonly docsSubdir?: string
  readonly schemasRelPath?: string
  readonly profileRelPath?: string
}

export interface MetaSetParams {
  readonly scope: MetaWorkspaceScope
  readonly entityId: string
  readonly sets?: readonly string[]
  readonly appends?: readonly string[]
  readonly createMissingKey?: boolean
  readonly dryRun?: boolean
  readonly noVerify?: boolean
  readonly noRecord?: boolean
}

export interface MetaProseParams {
  readonly scope: MetaWorkspaceScope
  readonly entityId: string
  readonly headingOrSlotId: string
  readonly content: string
  readonly mode?: 'replace' | 'append'
  readonly createMissingHeading?: boolean
  readonly dryRun?: boolean
  readonly noVerify?: boolean
  readonly noRecord?: boolean
}

export interface MetaCheckParams {
  readonly scope: MetaWorkspaceScope
  readonly profile?: string
  readonly recipe?: string
  readonly strict?: boolean
  readonly noDomainHooks?: boolean
}

export interface MetaGraphParams {
  readonly scope: MetaWorkspaceScope
  readonly brokenOnly?: boolean
  readonly orphansOnly?: boolean
  readonly format?: 'json' | 'mermaid'
}

export interface MetaShowRecipeParams {
  readonly workspaceDir: string
  readonly schemasDir: string
  readonly recipeId: string
}

export interface MetaPlatformAdapter {
  query(
    scope: MetaWorkspaceScope,
  ): CliExecResult<{
    totalRecords?: number
    matchedRecords?: number
    records?: unknown[]
  }>
  headings(
    scope: MetaWorkspaceScope,
  ): CliExecResult<{
    records?: unknown[]
  }>
  set(params: MetaSetParams): CliExecResult<Record<string, unknown>>
  prose(params: MetaProseParams): CliExecResult<Record<string, unknown>>
  check(params: MetaCheckParams): CliExecResult<Record<string, unknown>>
  graph(params: MetaGraphParams): CliExecResult<Record<string, unknown>>
  showRecipe(params: MetaShowRecipeParams): CliExecResult<CompiledRecipeGuide>
  invalidateWorkspace?(workspaceDir: string): void
}

function resolveScopePaths(scope: MetaWorkspaceScope) {
  const workspaceDir = resolve(scope.workspaceDir)
  return {
    workspaceDir,
    docsDir: join(workspaceDir, scope.docsSubdir ?? 'docs'),
    schemasDir: join(workspaceDir, scope.schemasRelPath ?? 'schemas'),
    profilePath: join(workspaceDir, scope.profileRelPath ?? 'config/profile.json'),
  }
}

export class CliMetaPlatformAdapter implements MetaPlatformAdapter {
  query(scope: MetaWorkspaceScope) {
    const paths = resolveScopePaths(scope)
    return runPlatformMetaCli<{
      totalRecords?: number
      matchedRecords?: number
      records?: unknown[]
    }>(
      [
        'query',
        '--root',
        paths.docsDir,
        '--schemas-dir',
        paths.schemasDir,
        '--domain-profile',
        paths.profilePath,
        '--json',
      ],
      paths.workspaceDir,
    )
  }

  headings(scope: MetaWorkspaceScope) {
    const paths = resolveScopePaths(scope)
    return runPlatformMetaCli<{ records?: unknown[] }>(
      [
        'headings',
        '--root',
        paths.docsDir,
        '--schemas-dir',
        paths.schemasDir,
        '--domain-profile',
        paths.profilePath,
        '--json',
      ],
      paths.workspaceDir,
    )
  }

  set(params: MetaSetParams) {
    const paths = resolveScopePaths(params.scope)
    const args: string[] = [
      'set',
      '--root',
      paths.docsDir,
      '--schemas-dir',
      paths.schemasDir,
      '--domain-profile',
      paths.profilePath,
      '--id',
      params.entityId,
    ]
    for (const s of params.sets ?? []) {
      args.push('--set', s)
    }
    for (const a of params.appends ?? []) {
      args.push('--append', a)
    }
    if (params.createMissingKey) {
      args.push('--create-missing-key')
    }
    if (params.noVerify ?? true) {
      args.push('--no-verify')
    }
    args.push(params.dryRun ? '--dry-run' : '--apply')
    if (params.noRecord ?? true) {
      args.push('--no-record')
    }
    args.push('--json')
    return runPlatformMetaCli<Record<string, unknown>>(args, paths.workspaceDir)
  }

  prose(params: MetaProseParams) {
    const paths = resolveScopePaths(params.scope)
    const args: string[] = [
      'prose',
      '--root',
      paths.docsDir,
      '--schemas-dir',
      paths.schemasDir,
      '--domain-profile',
      paths.profilePath,
      '--id',
      params.entityId,
      '--heading',
      params.headingOrSlotId,
      '--content',
      params.content,
      '--mode',
      params.mode ?? 'replace',
    ]
    if (params.createMissingHeading ?? true) {
      args.push('--create-missing-heading')
    }
    if (params.noVerify ?? true) {
      args.push('--no-verify')
    }
    args.push(params.dryRun ? '--dry-run' : '--apply')
    if (params.noRecord ?? true) {
      args.push('--no-record')
    }
    args.push('--json')
    return runPlatformMetaCli<Record<string, unknown>>(args, paths.workspaceDir)
  }

  check(params: MetaCheckParams) {
    const paths = resolveScopePaths(params.scope)
    const args: string[] = [
      'check',
      '--root',
      paths.docsDir,
      '--schemas-dir',
      paths.schemasDir,
      '--domain-profile',
      paths.profilePath,
    ]
    if (params.noDomainHooks) {
      args.push('--no-domain-hooks')
    }
    if (params.profile) {
      args.push('--profile', params.profile)
    }
    if (params.recipe) {
      args.push('--recipe', params.recipe)
    }
    if (params.strict ?? true) {
      args.push('--strict')
    }
    args.push('--json')
    return runPlatformMetaCli<Record<string, unknown>>(args, paths.workspaceDir)
  }

  graph(params: MetaGraphParams) {
    const paths = resolveScopePaths(params.scope)
    const args: string[] = [
      'graph',
      '--root',
      paths.docsDir,
      '--schemas-dir',
      paths.schemasDir,
      '--domain-profile',
      paths.profilePath,
    ]
    if (params.brokenOnly) {
      args.push('--broken')
    }
    if (params.orphansOnly) {
      args.push('--orphans')
    }
    if (params.format === 'mermaid') {
      args.push('--format', 'mermaid')
    } else {
      args.push('--json')
    }
    return runPlatformMetaCli<Record<string, unknown>>(args, paths.workspaceDir)
  }

  showRecipe(params: MetaShowRecipeParams) {
    return runPlatformMetaCli<CompiledRecipeGuide>(
      ['recipes', 'show', params.recipeId, '--schemas-dir', params.schemasDir, '--guide', '--json'],
      resolve(params.workspaceDir),
    )
  }
}

/**
 * Caching decorator over a `MetaPlatformAdapter` (defaults to `CliMetaPlatformAdapter`).
 * Caches repeated `query`, `headings`, `check`, `graph`, and `showRecipe` reads per workspace
 * and automatically invalidates all cached reads for that workspace when a live `set()` or `prose()`
 * (`dryRun !== true`) runs.
 */
export class CachedCliMetaPlatformAdapter implements MetaPlatformAdapter {
  private readonly inner: MetaPlatformAdapter
  private readonly cache = new Map<string, { readonly workspace: string; readonly value: unknown }>()
  private _hits = 0
  private _misses = 0
  private _invalidations = 0

  constructor(inner: MetaPlatformAdapter = new CliMetaPlatformAdapter()) {
    this.inner = inner
  }

  get stats(): { readonly hits: number; readonly misses: number; readonly invalidations: number } {
    return {
      hits: this._hits,
      misses: this._misses,
      invalidations: this._invalidations,
    }
  }

  invalidateWorkspace(workspaceDir: string): void {
    const abs = resolve(workspaceDir)
    let removed = 0
    for (const [k, entry] of this.cache.entries()) {
      if (entry.workspace === abs) {
        this.cache.delete(k)
        removed += 1
      }
    }
    if (removed > 0) {
      this._invalidations += 1
    }
  }

  clearAll(): void {
    if (this.cache.size > 0) {
      this.cache.clear()
      this._invalidations += 1
    }
  }

  private cached<T>(workspaceDir: string, key: string, compute: () => T): T {
    const abs = resolve(workspaceDir)
    const fullKey = `${abs}::${key}`
    if (this.cache.has(fullKey)) {
      this._hits += 1
      return this.cache.get(fullKey)!.value as T
    }
    this._misses += 1
    const val = compute()
    this.cache.set(fullKey, { workspace: abs, value: val })
    return val
  }

  query(scope: MetaWorkspaceScope) {
    const key = `query:${scope.docsSubdir ?? 'docs'}:${scope.schemasRelPath ?? 'schemas'}:${scope.profileRelPath ?? 'config/profile.json'}`
    return this.cached(scope.workspaceDir, key, () => this.inner.query(scope))
  }

  headings(scope: MetaWorkspaceScope) {
    const key = `headings:${scope.docsSubdir ?? 'docs'}:${scope.schemasRelPath ?? 'schemas'}:${scope.profileRelPath ?? 'config/profile.json'}`
    return this.cached(scope.workspaceDir, key, () => this.inner.headings(scope))
  }

  check(params: MetaCheckParams) {
    const s = params.scope
    const key = `check:${s.docsSubdir ?? 'docs'}:${s.profileRelPath ?? ''}:${params.profile ?? ''}:${params.recipe ?? ''}:${Boolean(params.strict ?? true)}:${Boolean(params.noDomainHooks)}`
    return this.cached(s.workspaceDir, key, () => this.inner.check(params))
  }

  graph(params: MetaGraphParams) {
    const s = params.scope
    const key = `graph:${s.docsSubdir ?? 'docs'}:${s.profileRelPath ?? ''}:${Boolean(params.brokenOnly)}:${Boolean(params.orphansOnly)}:${params.format ?? 'json'}`
    return this.cached(s.workspaceDir, key, () => this.inner.graph(params))
  }

  showRecipe(params: MetaShowRecipeParams) {
    const key = `showRecipe:${resolve(params.schemasDir)}:${params.recipeId}`
    return this.cached(params.workspaceDir, key, () => this.inner.showRecipe(params))
  }

  set(params: MetaSetParams) {
    const res = this.inner.set(params)
    if (!params.dryRun) {
      this.invalidateWorkspace(params.scope.workspaceDir)
    }
    return res
  }

  prose(params: MetaProseParams) {
    const res = this.inner.prose(params)
    if (!params.dryRun) {
      this.invalidateWorkspace(params.scope.workspaceDir)
    }
    return res
  }
}

export const defaultMetaPlatformAdapter: MetaPlatformAdapter = new CliMetaPlatformAdapter()
