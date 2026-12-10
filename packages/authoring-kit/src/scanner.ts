import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { blake3Unkeyed, formatBlake3Seal } from './hash-spec-v1-core.js'
import {
  classifyVaultFileKind,
  compareAsciiPaths,
  DEFAULT_SCAN_CACHE_FILENAME,
  diffVaultFileSections,
  diffWorkspaceScans,
  matchGlobAgainstRelPath,
  parseVaultIgnoreRules,
  sealMarkdownWithSpans,
  shouldIgnoreVaultPath,
  VAULT_IGNORE_FILENAME,
  type VaultIgnoreRule,
  WORKSPACE_SCAN_CACHE_FORMAT,
  WORKSPACE_SCAN_FORMAT,
  type WorkspaceScanCache,
  type WorkspaceScanCacheEntry,
  WorkspaceScanCacheZodSchema,
  type WorkspaceScanDiffReport,
  type WorkspaceScanManifest,
  WorkspaceScanManifestZodSchema,
  type WorkspaceVerifyIssue,
  type WorkspaceVerifyReport,
} from './scanner-core.js'
import { assertSafeVaultRelPath, computeVaultTreeDigest } from './vault/canonical.js'
import type { VaultFileEntry } from './vault/types.js'

export * from './scanner-core.js'

const TEXT_DECODER = new TextDecoder()
const Utf8TextZodSchema = z.string()

export interface ScanWorkspaceOptions {
  readonly workspaceDir: string
  /**
   * Explicit path to the incremental stat cache JSON (`workspace-scan-cache/v1`).
   * Omit this on read-only scans so arbitrary directories are never modified.
   */
  readonly cachePath?: string | undefined
  readonly noCache?: boolean | undefined
  readonly include?: readonly string[] | undefined
  readonly exclude?: readonly string[] | undefined
  readonly ignoreFile?: string | undefined
  readonly useVaultIgnore?: boolean | undefined
  readonly includeBytes?: boolean | undefined
  readonly scannedAt?: string | undefined
}

export interface ScanWorkspaceResult {
  readonly manifest: WorkspaceScanManifest
  readonly fileBytes?: ReadonlyMap<string, Uint8Array> | undefined
}

export interface VerifyWorkspaceOptions {
  readonly workspaceDir: string
  readonly baseline: WorkspaceScanManifest
  readonly allowExtraFiles?: boolean | undefined
  readonly include?: readonly string[] | undefined
  readonly exclude?: readonly string[] | undefined
  readonly ignoreFile?: string | undefined
  readonly useVaultIgnore?: boolean | undefined
}

function loadScanCache(cachePath: string | undefined): Record<string, WorkspaceScanCacheEntry> {
  if (!cachePath || !existsSync(cachePath)) {
    return {}
  }
  try {
    const parsed = WorkspaceScanCacheZodSchema.safeParse(JSON.parse(readFileSync(cachePath, 'utf8')))
    if (!parsed.success) {
      return {}
    }
    return { ...parsed.data.entries } as Record<string, WorkspaceScanCacheEntry>
  } catch {
    return {}
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(dir, `${path.basename(filePath)}.tmp-${randomUUID()}`)
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  renameSync(tmpPath, filePath)
}

function resolveInsideWorkspaceRel(workspaceDir: string, targetPath?: string): string | null {
  if (!targetPath) return null
  const rel = path.relative(workspaceDir, path.resolve(targetPath)).replace(/\\/g, '/')
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null
  }
  return rel
}

/**
 * Scans a local workspace using `hash-spec/v1` (BLAKE3 file digests + RapidHash V3 Markdown section seals)
 * independently of `.spec-vault`, honoring `.vaultignore` rules and optional `stat(mtime, size)` caching.
 */
export function scanWorkspace(options: ScanWorkspaceOptions): ScanWorkspaceResult {
  const startedAt = Date.now()
  const workspaceDir = path.resolve(options.workspaceDir)
  const useCache = Boolean(options.cachePath) && !options.noCache
  const cacheAbsPath = options.cachePath ? path.resolve(options.cachePath) : undefined
  const cacheRelInWorkspace = resolveInsideWorkspaceRel(workspaceDir, cacheAbsPath)

  let ignoreRules: readonly VaultIgnoreRule[] = []
  if (options.useVaultIgnore !== false) {
    const ignoreFilePath = options.ignoreFile
      ? path.resolve(workspaceDir, options.ignoreFile)
      : path.join(workspaceDir, VAULT_IGNORE_FILENAME)
    if (existsSync(ignoreFilePath)) {
      ignoreRules = parseVaultIgnoreRules(readFileSync(ignoreFilePath, 'utf8'))
    }
  }

  const excludeGlobs = (options.exclude ?? []).map((g) => g.trim()).filter(Boolean)
  const includeGlobs = (options.include ?? []).map((g) => g.trim()).filter(Boolean)

  let ignoredCount = 0
  const candidateRelPaths: string[] = []

  const walk = (dir: string, prefix: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareAsciiPaths(a.name, b.name),
    )
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (cacheRelInWorkspace && rel === cacheRelInWorkspace) {
        continue
      }
      if (!entry.isDirectory() && entry.name === DEFAULT_SCAN_CACHE_FILENAME) {
        continue
      }
      if (entry.isDirectory()) {
        if (shouldIgnoreVaultPath(rel, true, ignoreRules)) {
          ignoredCount += 1
          continue
        }
        walk(path.join(dir, entry.name), rel)
        continue
      }
      if (!entry.isFile()) {
        continue
      }
      if (
        shouldIgnoreVaultPath(rel, false, ignoreRules) ||
        excludeGlobs.some((glob) => matchGlobAgainstRelPath(glob, rel))
      ) {
        ignoredCount += 1
        continue
      }
      if (
        includeGlobs.length > 0 &&
        !includeGlobs.some((glob) => matchGlobAgainstRelPath(glob, rel))
      ) {
        ignoredCount += 1
        continue
      }
      assertSafeVaultRelPath(rel)
      candidateRelPaths.push(rel)
    }
  }

  if (existsSync(workspaceDir)) {
    walk(workspaceDir, '')
  }
  candidateRelPaths.sort(compareAsciiPaths)

  const prevCache = !options.noCache && cacheAbsPath ? loadScanCache(cacheAbsPath) : {}
  const nextCacheEntries: Record<string, WorkspaceScanCacheEntry> = {}
  const files: VaultFileEntry[] = []
  const fileBytes = options.includeBytes ? new Map<string, Uint8Array>() : undefined

  let cacheHits = 0
  let cacheMisses = 0
  let totalBytes = 0
  let markdownFiles = 0
  let totalSections = 0

  for (const rel of candidateRelPaths) {
    const abs = path.join(workspaceDir, rel)
    const st = statSync(abs)
    const mtimeMs = Math.trunc(st.mtimeMs)
    const size = st.size
    const cached = !options.noCache ? prevCache[rel] : undefined

    let entry: VaultFileEntry | undefined

    if (options.includeBytes) {
      const bytes = new Uint8Array(readFileSync(abs))
      fileBytes!.set(rel, bytes)
      const digest = formatBlake3Seal(blake3Unkeyed(bytes))
      const kind = classifyVaultFileKind(rel)
      if (
        cached &&
        cached.mtimeMs === mtimeMs &&
        cached.size === size &&
        cached.entry.digest === digest &&
        cached.entry.kind === kind
      ) {
        entry = cached.entry
        cacheHits += 1
      } else {
        cacheMisses += 1
        if (kind === 'markdown') {
          const sealed = sealMarkdownWithSpans(Utf8TextZodSchema.parse(TEXT_DECODER.decode(bytes)))
          entry = {
            path: rel,
            kind,
            digest,
            size: bytes.byteLength,
            docSeal: sealed.docSeal,
            sections: sealed.sections,
          }
        } else {
          entry = {
            path: rel,
            kind,
            digest,
            size: bytes.byteLength,
          }
        }
      }
    } else if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
      entry = cached.entry
      cacheHits += 1
    } else {
      cacheMisses += 1
      const bytes = new Uint8Array(readFileSync(abs))
      const digest = formatBlake3Seal(blake3Unkeyed(bytes))
      const kind = classifyVaultFileKind(rel)
      if (kind === 'markdown') {
        const sealed = sealMarkdownWithSpans(Utf8TextZodSchema.parse(TEXT_DECODER.decode(bytes)))
        entry = {
          path: rel,
          kind,
          digest,
          size: bytes.byteLength,
          docSeal: sealed.docSeal,
          sections: sealed.sections,
        }
      } else {
        entry = {
          path: rel,
          kind,
          digest,
          size: bytes.byteLength,
        }
      }
    }

    files.push(entry)
    nextCacheEntries[rel] = {
      path: rel,
      mtimeMs,
      size,
      entry,
    }
    totalBytes += entry.size
    if (entry.kind === 'markdown') {
      markdownFiles += 1
      totalSections += entry.sections?.length ?? 0
    }
  }

  const scannedAt = options.scannedAt ?? new Date().toISOString()
  const treeDigest = computeVaultTreeDigest(files)
  const manifest: WorkspaceScanManifest = {
    format: WORKSPACE_SCAN_FORMAT,
    hashSpec: 'hash-spec/v1',
    scannedAt,
    treeDigest,
    files,
    stats: {
      totalFiles: files.length,
      totalBytes,
      markdownFiles,
      totalSections,
      cacheHits,
      cacheMisses,
      ignoredCount,
      durationMs: Math.max(0, Date.now() - startedAt),
    },
  }

  if (useCache && cacheAbsPath) {
    const cachePayload: WorkspaceScanCache = {
      format: WORKSPACE_SCAN_CACHE_FORMAT,
      hashSpec: 'hash-spec/v1',
      updatedAt: scannedAt,
      entries: nextCacheEntries,
    }
    writeJsonAtomic(cacheAbsPath, cachePayload)
  }

  return {
    manifest,
    ...(fileBytes ? { fileBytes } : {}),
  }
}

/**
 * Cryptographically verifies a local workspace against a baseline `WorkspaceScanManifest`.
 * Always bypasses `mtime`/`size` caches (`noCache: true`) so same-size tampering is detected.
 */
export function verifyWorkspaceAgainstManifest(
  options: VerifyWorkspaceOptions,
): WorkspaceVerifyReport {
  const actualResult = scanWorkspace({
    workspaceDir: options.workspaceDir,
    noCache: true,
    include: options.include,
    exclude: options.exclude,
    ignoreFile: options.ignoreFile,
    useVaultIgnore: options.useVaultIgnore,
  })
  const actual = actualResult.manifest
  const diff: WorkspaceScanDiffReport = diffWorkspaceScans(options.baseline, actual)

  const baseByPath = new Map(options.baseline.files.map((f) => [f.path, f]))
  const actualByPath = new Map(actual.files.map((f) => [f.path, f]))
  const issues: WorkspaceVerifyIssue[] = []

  for (const removedPath of diff.removed) {
    const baseFile = baseByPath.get(removedPath)!
    issues.push({
      code: 'MISSING_FILE',
      path: removedPath,
      expected: baseFile.digest,
      detail: `Baseline file '${removedPath}' is missing from workspace.`,
    })
  }

  if (!options.allowExtraFiles) {
    for (const addedPath of diff.added) {
      const actualFile = actualByPath.get(addedPath)!
      issues.push({
        code: 'EXTRA_FILE',
        path: addedPath,
        actual: actualFile.digest,
        detail: `Unexpected untracked file '${addedPath}' present in workspace.`,
      })
    }
  }

  for (const modPath of diff.modified) {
    const baseFile = baseByPath.get(modPath)!
    const actualFile = actualByPath.get(modPath)!
    if (baseFile.digest !== actualFile.digest) {
      issues.push({
        code: 'DIGEST_MISMATCH',
        path: modPath,
        expected: baseFile.digest,
        actual: actualFile.digest,
        detail: `BLAKE3 digest mismatch on '${modPath}' (${baseFile.digest} !== ${actualFile.digest}).`,
      })
    }
    if (baseFile.docSeal !== actualFile.docSeal) {
      issues.push({
        code: 'DOC_SEAL_MISMATCH',
        path: modPath,
        expected: baseFile.docSeal,
        actual: actualFile.docSeal,
        detail: `Markdown doc_seal mismatch on '${modPath}'.`,
      })
    }
    const sectionDiffs = diffVaultFileSections(baseFile, actualFile) ?? []
    for (const secDiff of sectionDiffs) {
      if (secDiff.status === 'unchanged') continue
      issues.push({
        code: 'SECTION_HASH_MISMATCH',
        path: modPath,
        sectionId: secDiff.id,
        expected: secDiff.baseHash,
        actual: secDiff.nextHash,
        detail: `Markdown section '${secDiff.id}' (${secDiff.title}) ${secDiff.status} in '${modPath}'.`,
      })
    }
  }

  const checkedSections = options.baseline.files.reduce(
    (sum, f) => sum + (f.sections?.length ?? 0),
    0,
  )

  return {
    ok:
      issues.length === 0 &&
      (options.allowExtraFiles ? true : actual.treeDigest === options.baseline.treeDigest),
    expectedTreeDigest: options.baseline.treeDigest,
    actualTreeDigest: actual.treeDigest,
    checkedFiles: options.baseline.files.length,
    checkedSections,
    issues,
    diff,
  }
}

export function saveScanManifest(filePath: string, manifest: WorkspaceScanManifest): void {
  writeJsonAtomic(path.resolve(filePath), manifest)
}

export function loadScanManifest(filePath: string): WorkspaceScanManifest {
  return WorkspaceScanManifestZodSchema.parse(
    JSON.parse(readFileSync(path.resolve(filePath), 'utf8')),
  ) as WorkspaceScanManifest
}
