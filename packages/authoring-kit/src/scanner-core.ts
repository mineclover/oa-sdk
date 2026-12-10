import { z } from 'zod'
import {
  type MdMetaSectionInput,
  sealMdMetaDocument,
} from './hash-spec-v1-core.js'
import { assertSafeVaultRelPath, computeVaultTreeDigest } from './vault/canonical.js'
import {
  type Blake3Seal,
  type RapidHashV3,
  type VaultFileDiffItem,
  type VaultFileEntry,
  VaultFileEntryZodSchema,
  type VaultFileKind,
  type VaultSectionDiffItem,
  type VaultSectionEntry,
} from './vault/types.js'

const TEXT_ENCODER = new TextEncoder()

export const WORKSPACE_SCAN_FORMAT = 'workspace-scan/v1' as const
export const WORKSPACE_SCAN_CACHE_FORMAT = 'workspace-scan-cache/v1' as const
export const VAULT_IGNORE_FILENAME = '.vaultignore' as const
export const DEFAULT_SCAN_CACHE_FILENAME = '.spec-scan-cache.json' as const

export const DEFAULT_SCAN_IGNORE_DIRS: readonly string[] = [
  '.spec-vault',
  '.git',
  'node_modules',
  'dist',
  '.next',
  'build',
  'coverage',
  '.turbo',
  'target',
]

const DEFAULT_SCAN_IGNORE_DIR_SET = new Set<string>(DEFAULT_SCAN_IGNORE_DIRS)

export interface VaultIgnoreRule {
  readonly raw: string
  readonly pattern: string
  readonly negated: boolean
  readonly directoryOnly: boolean
  readonly anchoredOrHasSlash: boolean
}

export const WorkspaceScanStatsZodSchema = z.object({
  totalFiles: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  markdownFiles: z.number().int().nonnegative(),
  totalSections: z.number().int().nonnegative(),
  cacheHits: z.number().int().nonnegative(),
  cacheMisses: z.number().int().nonnegative(),
  ignoredCount: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
})

export interface WorkspaceScanStats {
  readonly totalFiles: number
  readonly totalBytes: number
  readonly markdownFiles: number
  readonly totalSections: number
  readonly cacheHits: number
  readonly cacheMisses: number
  readonly ignoredCount: number
  readonly durationMs: number
}

export const WorkspaceScanManifestZodSchema = z.object({
  format: z.literal(WORKSPACE_SCAN_FORMAT),
  hashSpec: z.literal('hash-spec/v1'),
  scannedAt: z.string().min(1),
  treeDigest: z.string().regex(/^b3:[0-9a-f]{64}$/),
  files: z.array(VaultFileEntryZodSchema),
  stats: WorkspaceScanStatsZodSchema,
})

export interface WorkspaceScanManifest {
  readonly format: typeof WORKSPACE_SCAN_FORMAT
  readonly hashSpec: 'hash-spec/v1'
  readonly scannedAt: string
  readonly treeDigest: Blake3Seal
  readonly files: readonly VaultFileEntry[]
  readonly stats: WorkspaceScanStats
}

export const WorkspaceScanCacheEntryZodSchema = z.object({
  path: z.string().min(1),
  mtimeMs: z.number().int(),
  size: z.number().int().nonnegative(),
  entry: VaultFileEntryZodSchema,
})

export interface WorkspaceScanCacheEntry {
  readonly path: string
  readonly mtimeMs: number
  readonly size: number
  readonly entry: VaultFileEntry
}

export const WorkspaceScanCacheZodSchema = z.object({
  format: z.literal(WORKSPACE_SCAN_CACHE_FORMAT),
  hashSpec: z.literal('hash-spec/v1'),
  updatedAt: z.string().min(1),
  entries: z.record(z.string(), WorkspaceScanCacheEntryZodSchema),
})

export interface WorkspaceScanCache {
  readonly format: typeof WORKSPACE_SCAN_CACHE_FORMAT
  readonly hashSpec: 'hash-spec/v1'
  readonly updatedAt: string
  readonly entries: Record<string, WorkspaceScanCacheEntry>
}

export interface ChangedSectionTarget {
  readonly path: string
  readonly sectionId: string
  readonly title: string
  readonly status: 'added' | 'modified' | 'removed'
  readonly baseHash?: RapidHashV3 | undefined
  readonly targetHash?: RapidHashV3 | undefined
}

export interface WorkspaceScanDiffReport {
  readonly baseTreeDigest: Blake3Seal | null
  readonly targetTreeDigest: Blake3Seal
  readonly treeChanged: boolean
  readonly added: readonly string[]
  readonly modified: readonly string[]
  readonly removed: readonly string[]
  readonly unchangedCount: number
  readonly fileDiffs: readonly VaultFileDiffItem[]
  readonly changedSectionTargets: readonly ChangedSectionTarget[]
}

export type WorkspaceVerifyIssueCode =
  | 'MISSING_FILE'
  | 'EXTRA_FILE'
  | 'DIGEST_MISMATCH'
  | 'DOC_SEAL_MISMATCH'
  | 'SECTION_HASH_MISMATCH'

export interface WorkspaceVerifyIssue {
  readonly code: WorkspaceVerifyIssueCode
  readonly path: string
  readonly sectionId?: string | undefined
  readonly expected?: string | undefined
  readonly actual?: string | undefined
  readonly detail: string
}

export interface WorkspaceVerifyReport {
  readonly ok: boolean
  readonly expectedTreeDigest: Blake3Seal
  readonly actualTreeDigest: Blake3Seal
  readonly checkedFiles: number
  readonly checkedSections: number
  readonly issues: readonly WorkspaceVerifyIssue[]
  readonly diff: WorkspaceScanDiffReport
}

export interface ParsedMarkdownSectionSpan {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly level: number
  readonly startLine: number
  readonly endLine: number
  readonly byteLength: number
}

/**
 * Deterministic ASCII code-point string comparison (matches Rust `str::cmp` bit-for-bit).
 */
export function compareAsciiPaths(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * Classifies a workspace relative path into a `VaultFileKind`.
 */
export function classifyVaultFileKind(relPath: string): VaultFileKind {
  const lower = relPath.toLowerCase()
  if (lower.endsWith('.tsp')) return 'tsp'
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'markdown'
  if (
    lower.endsWith('.schema.json') ||
    lower.endsWith('profile.json') ||
    lower.endsWith('registry.json') ||
    lower.endsWith('manifest.json')
  ) {
    return 'contract'
  }
  if (lower.endsWith('.json')) return 'json'
  if (lower.startsWith('artifacts/')) return 'artifact'
  return 'other'
}

/**
 * Splits a Markdown document into heading-delimited section spans (`#..####`).
 * Pure Web Standard (`TextEncoder`, zero `Buffer` / `node:*`).
 */
export function parseMarkdownSectionsWithSpans(
  markdown: string,
): readonly ParsedMarkdownSectionSpan[] {
  const normalized = markdown.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const result: ParsedMarkdownSectionSpan[] = []

  let currentId = 'sec_preamble'
  let currentTitle = 'Document Preamble'
  let currentLevel = 1
  let startLine = 1
  let buffer: string[] = []
  let index = 0

  const flush = (endLine: number) => {
    const body = buffer.join('\n').trim()
    if (result.length === 0 && !body && currentId === 'sec_preamble') {
      buffer = []
      return
    }
    const rawSlice = lines.slice(startLine - 1, endLine).join('\n')
    result.push({
      id: currentId,
      title: currentTitle,
      body: body || currentTitle,
      level: currentLevel,
      startLine,
      endLine: Math.max(startLine, endLine),
      byteLength: TEXT_ENCODER.encode(rawSlice).byteLength,
    })
    buffer = []
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const lineNum = i + 1
    const headingMatch = /^(#{1,4})\s+(.+?)\s*$/.exec(line)
    if (headingMatch) {
      flush(lineNum - 1)
      index += 1
      const title = headingMatch[2]!.trim()
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
      currentId = `sec_${String(index).padStart(2, '0')}${slug ? `-${slug}` : ''}`
      currentTitle = title
      currentLevel = headingMatch[1]!.length
      startLine = lineNum
    } else {
      buffer.push(line)
    }
  }
  flush(lines.length)

  if (result.length === 0) {
    const body = normalized.trim() || 'Document'
    result.push({
      id: 'sec_document',
      title: 'Document',
      body,
      level: 1,
      startLine: 1,
      endLine: Math.max(1, lines.length),
      byteLength: TEXT_ENCODER.encode(normalized).byteLength,
    })
  }

  return result
}

/**
 * Seals all Markdown sections with `RapidHash V3` and the logical document with `BLAKE3`.
 */
export function sealMarkdownWithSpans(markdown: string): {
  readonly docSeal: Blake3Seal
  readonly sections: readonly VaultSectionEntry[]
} {
  const spans = parseMarkdownSectionsWithSpans(markdown)
  const sealInputs: MdMetaSectionInput[] = spans.map((s) => ({
    id: s.id,
    title: s.title,
    body: s.body,
  }))
  const sealed = sealMdMetaDocument(sealInputs)
  const sections: VaultSectionEntry[] = sealed.sections.map((sec, idx) => {
    const span = spans[idx]!
    return {
      id: sec.id,
      title: sec.title,
      hash: sec.hash,
      level: span.level,
      startLine: span.startLine,
      endLine: span.endLine,
      byteLength: span.byteLength,
    }
  })
  return {
    docSeal: sealed.doc_seal,
    sections,
  }
}

type GlobToken =
  | { readonly kind: 'star-star-slash' }
  | { readonly kind: 'star-star' }
  | { readonly kind: 'star' }
  | { readonly kind: 'question' }
  | { readonly kind: 'literal'; readonly ch: string }

function tokenizeGlob(pattern: string): GlobToken[] {
  const chars = Array.from(pattern)
  const tokens: GlobToken[] = []
  let i = 0
  while (i < chars.length) {
    if (chars[i] === '*' && chars[i + 1] === '*') {
      if (chars[i + 2] === '/') {
        tokens.push({ kind: 'star-star-slash' })
        i += 3
        continue
      }
      tokens.push({ kind: 'star-star' })
      i += 2
      continue
    }
    if (chars[i] === '*') {
      tokens.push({ kind: 'star' })
      i += 1
      continue
    }
    if (chars[i] === '?') {
      tokens.push({ kind: 'question' })
      i += 1
      continue
    }
    tokens.push({ kind: 'literal', ch: chars[i]! })
    i += 1
  }
  return tokens
}

/**
 * Deterministic cross-language glob matcher supporting recursive dir wildcards,
 * single-segment wildcards, and single-character wildcards (`?`).
 */
export function matchGlobPattern(pattern: string, relPath: string): boolean {
  const cleanPattern = pattern.replace(/^\.\//, '')
  const cleanPath = relPath.replace(/^\.\//, '')
  const tokens = tokenizeGlob(cleanPattern)
  const chars = Array.from(cleanPath)
  const tLen = tokens.length
  const sLen = chars.length

  let dp = new Uint8Array(sLen + 1)
  dp[0] = 1

  for (let ti = 0; ti < tLen; ti += 1) {
    const tok = tokens[ti]!
    const next = new Uint8Array(sLen + 1)

    for (let si = 0; si <= sLen; si += 1) {
      if (dp[si] === 0) continue

      if (tok.kind === 'star-star-slash') {
        next[si] = 1
        for (let k = si; k < sLen; k += 1) {
          if (chars[k] === '/') {
            next[k + 1] = 1
          }
        }
      } else if (tok.kind === 'star-star') {
        for (let k = si; k <= sLen; k += 1) {
          next[k] = 1
        }
      } else if (tok.kind === 'star') {
        next[si] = 1
        for (let k = si; k < sLen; k += 1) {
          if (chars[k] === '/') break
          next[k + 1] = 1
        }
      } else if (tok.kind === 'question') {
        if (si < sLen && chars[si] !== '/') {
          next[si + 1] = 1
        }
      } else if (si < sLen && chars[si] === tok.ch) {
        next[si + 1] = 1
      }
    }

    dp = next
  }

  return dp[sLen] === 1
}

/**
 * Matches a user-supplied glob against `relPath` (or against its basename when the glob has no slash).
 */
export function matchGlobAgainstRelPath(glob: string, relPath: string): boolean {
  const clean = glob.trim().replace(/^\/+/, '').replace(/\/+$/, '')
  if (!clean) return false
  if (clean.includes('/')) {
    return (
      matchGlobPattern(clean, relPath) ||
      matchGlobPattern(`${clean}/**`, relPath)
    )
  }
  const segments = relPath.split('/')
  const basename = segments[segments.length - 1] ?? relPath
  return matchGlobPattern(clean, relPath) || matchGlobPattern(clean, basename)
}

/**
 * Parses `.vaultignore` contents into ordered `VaultIgnoreRule` entries.
 */
export function parseVaultIgnoreRules(content: string): readonly VaultIgnoreRule[] {
  const rules: VaultIgnoreRule[] = []
  const lines = content.replace(/\r\n?/g, '\n').split('\n')
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    let negated = false
    let body = trimmed
    if (body.startsWith('!')) {
      negated = true
      body = body.slice(1).trim()
    }
    if (!body) continue
    const anchored = body.startsWith('/')
    if (anchored) {
      body = body.replace(/^\/+/, '')
    }
    const directoryOnly = body.endsWith('/')
    if (directoryOnly) {
      body = body.replace(/\/+$/, '')
    }
    if (!body) continue
    const hasSlash = anchored || body.includes('/')
    rules.push({
      raw: trimmed,
      pattern: body,
      negated,
      directoryOnly,
      anchoredOrHasSlash: hasSlash,
    })
  }
  return rules
}

function doesRuleMatchPath(rule: VaultIgnoreRule, relPath: string, isDir: boolean): boolean {
  const segments = relPath.split('/')
  if (rule.directoryOnly) {
    if (rule.anchoredOrHasSlash) {
      if (isDir && matchGlobPattern(rule.pattern, relPath)) {
        return true
      }
      return matchGlobPattern(`${rule.pattern}/**`, relPath)
    }
    const limit = isDir ? segments.length : segments.length - 1
    for (let i = 0; i < limit; i += 1) {
      if (matchGlobPattern(rule.pattern, segments[i]!)) {
        return true
      }
    }
    return false
  }

  if (rule.anchoredOrHasSlash) {
    return (
      matchGlobPattern(rule.pattern, relPath) ||
      matchGlobPattern(`${rule.pattern}/**`, relPath)
    )
  }

  if (matchGlobPattern(rule.pattern, relPath)) {
    return true
  }
  if (isDir) {
    return matchGlobPattern(rule.pattern, segments[segments.length - 1]!)
  }
  for (const seg of segments) {
    if (matchGlobPattern(rule.pattern, seg)) {
      return true
    }
  }
  return false
}

/**
 * Evaluates `.vaultignore` rules and default ignore directories on a relative path.
 * When `isDir` is true and an ignore rule matches, returns `false` (allow descend)
 * if any later negated rule could re-include files inside the directory.
 */
export function shouldIgnoreVaultPath(
  relPath: string,
  isDir: boolean,
  rules: readonly VaultIgnoreRule[],
): boolean {
  const clean = relPath.replace(/^\/+/, '').replace(/\/+$/, '')
  if (!clean) return false
  const segments = clean.split('/')
  for (const seg of segments) {
    if (DEFAULT_SCAN_IGNORE_DIR_SET.has(seg)) {
      return true
    }
  }
  if (!isDir && segments[segments.length - 1] === DEFAULT_SCAN_CACHE_FILENAME) {
    return true
  }

  let ignored = false
  let lastMatchedIdx = -1
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i]!
    if (doesRuleMatchPath(rule, clean, isDir)) {
      ignored = !rule.negated
      lastMatchedIdx = i
    }
  }

  if (ignored && isDir) {
    for (let j = lastMatchedIdx + 1; j < rules.length; j += 1) {
      const later = rules[j]!
      if (!later.negated) continue
      if (
        !later.anchoredOrHasSlash ||
        later.pattern.startsWith(`${clean}/`) ||
        later.pattern.startsWith('**')
      ) {
        return false
      }
    }
  }

  return ignored
}

/**
 * Diffs Markdown sections between two `VaultFileEntry` snapshots using `RapidHash V3`.
 */
export function diffVaultFileSections(
  baseFile?: VaultFileEntry,
  nextFile?: VaultFileEntry,
): readonly VaultSectionDiffItem[] | undefined {
  const baseSections = baseFile?.sections ?? []
  const nextSections = nextFile?.sections ?? []
  if (baseSections.length === 0 && nextSections.length === 0) {
    return undefined
  }

  const baseById = new Map(baseSections.map((s) => [s.id, s]))
  const nextById = new Map(nextSections.map((s) => [s.id, s]))
  const diffs: VaultSectionDiffItem[] = []

  for (const [id, baseSec] of baseById) {
    const nextSec = nextById.get(id)
    if (!nextSec) {
      diffs.push({
        id,
        title: baseSec.title,
        status: 'removed',
        baseHash: baseSec.hash,
      })
      continue
    }
    diffs.push({
      id,
      title: nextSec.title,
      status: baseSec.hash === nextSec.hash ? 'unchanged' : 'modified',
      baseHash: baseSec.hash,
      nextHash: nextSec.hash,
    })
  }

  for (const [id, nextSec] of nextById) {
    if (!baseById.has(id)) {
      diffs.push({
        id,
        title: nextSec.title,
        status: 'added',
        nextHash: nextSec.hash,
      })
    }
  }

  return diffs
}

/**
 * Compares two `WorkspaceScanManifest` snapshots across files and Markdown sections,
 * producing `changedSectionTargets` for incremental downstream re-validation/re-authoring.
 */
export function diffWorkspaceScans(
  base: WorkspaceScanManifest | null,
  next: WorkspaceScanManifest,
): WorkspaceScanDiffReport {
  const baseFiles = base?.files ?? []
  const nextFiles = next.files
  const baseByPath = new Map(baseFiles.map((f) => [f.path, f]))
  const nextByPath = new Map(nextFiles.map((f) => [f.path, f]))

  const added: string[] = []
  const modified: string[] = []
  const removed: string[] = []
  const fileDiffs: VaultFileDiffItem[] = []
  const changedSectionTargets: ChangedSectionTarget[] = []
  let unchangedCount = 0

  for (const [filePath, baseFile] of baseByPath) {
    assertSafeVaultRelPath(filePath)
    const nextFile = nextByPath.get(filePath)
    if (!nextFile) {
      removed.push(filePath)
      const sectionDiffs = diffVaultFileSections(baseFile, undefined)
      fileDiffs.push({
        path: filePath,
        status: 'removed',
        baseDigest: baseFile.digest,
        ...(sectionDiffs ? { sectionDiffs } : {}),
      })
      for (const s of sectionDiffs ?? []) {
        if (s.status !== 'unchanged') {
          changedSectionTargets.push({
            path: filePath,
            sectionId: s.id,
            title: s.title,
            status: s.status,
            ...(s.baseHash ? { baseHash: s.baseHash } : {}),
          })
        }
      }
      continue
    }

    if (baseFile.digest !== nextFile.digest || baseFile.docSeal !== nextFile.docSeal) {
      modified.push(filePath)
      const sectionDiffs = diffVaultFileSections(baseFile, nextFile)
      fileDiffs.push({
        path: filePath,
        status: 'modified',
        baseDigest: baseFile.digest,
        nextDigest: nextFile.digest,
        ...(sectionDiffs ? { sectionDiffs } : {}),
      })
      for (const s of sectionDiffs ?? []) {
        if (s.status !== 'unchanged') {
          changedSectionTargets.push({
            path: filePath,
            sectionId: s.id,
            title: s.title,
            status: s.status,
            ...(s.baseHash ? { baseHash: s.baseHash } : {}),
            ...(s.nextHash ? { targetHash: s.nextHash } : {}),
          })
        }
      }
    } else {
      unchangedCount += 1
    }
  }

  for (const [filePath, nextFile] of nextByPath) {
    assertSafeVaultRelPath(filePath)
    if (baseByPath.has(filePath)) continue
    added.push(filePath)
    const sectionDiffs = diffVaultFileSections(undefined, nextFile)
    fileDiffs.push({
      path: filePath,
      status: 'added',
      nextDigest: nextFile.digest,
      ...(sectionDiffs ? { sectionDiffs } : {}),
    })
    for (const s of sectionDiffs ?? []) {
      if (s.status !== 'unchanged') {
        changedSectionTargets.push({
          path: filePath,
          sectionId: s.id,
          title: s.title,
          status: s.status,
          ...(s.nextHash ? { targetHash: s.nextHash } : {}),
        })
      }
    }
  }

  added.sort(compareAsciiPaths)
  modified.sort(compareAsciiPaths)
  removed.sort(compareAsciiPaths)
  fileDiffs.sort((a, b) => compareAsciiPaths(a.path, b.path))
  changedSectionTargets.sort((a, b) => {
    const pCmp = compareAsciiPaths(a.path, b.path)
    return pCmp !== 0 ? pCmp : compareAsciiPaths(a.sectionId, b.sectionId)
  })

  const baseTreeDigest = base?.treeDigest ?? null
  const targetTreeDigest = next.treeDigest || computeVaultTreeDigest(next.files)

  return {
    baseTreeDigest,
    targetTreeDigest,
    treeChanged: baseTreeDigest !== targetTreeDigest,
    added,
    modified,
    removed,
    unchangedCount,
    fileDiffs,
    changedSectionTargets,
  }
}
