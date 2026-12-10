/**
 * Fail-Closed SHA-256 Pin & Contract Registry Verifier (`contract-pin-verifier.ts`).
 *
 * Ensures Zero Sibling Coupling & immutable contract consumption:
 *   1. `verifyMdMetaRegistryPins(registryPath)`: verifies every recipe listed in
 *      `md-meta-recipe-registry/v1` exists inside the registry directory without path traversal
 *      and matches declared `sha256` & `bytes`.
 *   2. `verifyGoogleToolsVendorPin(pinPath)`: verifies `video-models-consumption-pin/v1`
 *      manifest integrity (`sourceCommit` 40-hex SHA, `bundleDir`, every entry's SHA-256 & byte size).
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/

const MdMetaRegistryPinFileZodSchema = z.object({
  format: z.string().optional(),
  entries: z
    .array(
      z.object({
        id: z.string().optional(),
        file: z.string().optional(),
        sha256: z.string().optional(),
        bytes: z.number().optional(),
      }),
    )
    .optional(),
})

const GoogleToolsVendorPinFileZodSchema = z.object({
  format: z.string().optional(),
  sourceRepo: z.string().optional(),
  sourceCommit: z.string().optional(),
  shortCommit: z.string().optional(),
  bundleDir: z.string().optional(),
  files: z
    .array(
      z.object({
        path: z.string().optional(),
        sha256: z.string().optional(),
        bytes: z.number().optional(),
      }),
    )
    .optional(),
})

import {
  blake3Unkeyed,
  computeFileTransferSeal,
  formatBlake3Seal,
  verifyFileTransferSeal,
} from './hash-spec-v1.js'

export const DEFAULT_NOVEL_ENGINE_MD_META_DIR =
  process.env.NOVEL_ENGINE_MD_META_DIR ??
  (process.env.NOVEL_ENGINE_ROOT
    ? join(process.env.NOVEL_ENGINE_ROOT, 'contracts/md-meta')
    : '/Users/junwoobang/workflow/writing-workspace/novel-engine-ts/contracts/md-meta')

export const DEFAULT_GOOGLE_TOOLS_ROOT =
  process.env.GOOGLE_TOOLS_ROOT ?? '/Users/junwoobang/workflow/google-tools'

export const DEFAULT_GOOGLE_TOOLS_PIN_PATH =
  process.env.GOOGLE_TOOLS_PIN_PATH ??
  join(DEFAULT_GOOGLE_TOOLS_ROOT, 'scripts/video-models-consumption/pin.json')

export interface PinMismatchIssue {
  readonly file: string
  readonly reason: string
  readonly expectedSha256?: string
  readonly actualSha256?: string
  readonly expectedBytes?: number
  readonly actualBytes?: number
}

export interface MdMetaRegistryPinReport {
  readonly valid: boolean
  readonly registryPath: string
  readonly checkedEntries: number
  readonly missingFiles: readonly string[]
  readonly mismatches: readonly PinMismatchIssue[]
  readonly recipeIds: readonly string[]
  readonly blake3Seals: Readonly<Record<string, `b3:${string}`>>
  readonly transferSeal: `b3:${string}`
}

export interface GoogleToolsVendorPinReport {
  readonly valid: boolean
  readonly pinPath: string
  readonly sourceRepo: string
  readonly sourceCommit: string
  readonly shortCommit: string
  readonly bundleDir: string
  readonly totalFiles: number
  readonly verifiedFiles: number
  readonly missingFiles: readonly string[]
  readonly mismatches: readonly PinMismatchIssue[]
  readonly blake3Seals: Readonly<Record<string, `b3:${string}`>>
  readonly transferSeal: `b3:${string}`
}

export interface ArtifactTransferSealReport {
  readonly valid: boolean
  readonly baseDir: string
  readonly checkedFiles: number
  readonly missingFiles: readonly string[]
  readonly mismatches: readonly {
    readonly file: string
    readonly expected: string
    readonly actual?: string
    readonly reason: string
  }[]
}

function computeManifestTransferSeal(seals: Readonly<Record<string, `b3:${string}`>>): `b3:${string}` {
  const canonical = Object.keys(seals)
    .sort()
    .map((key) => `${key}\0${seals[key]}`)
    .join('\n')
  return formatBlake3Seal(blake3Unkeyed(canonical))
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function resolveInsideRoot(rootDir: string, relPath: string): string | undefined {
  if (!relPath || isAbsolute(relPath)) return undefined
  const realRoot = resolve(rootDir)
  const target = resolve(realRoot, relPath)
  const rel = relative(realRoot, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return undefined
  }
  return target
}

/**
 * Verifies every entry declared in a `md-meta-recipe-registry/v1` JSON file
 * against its SHA-256 digest and byte size on disk.
 */
export function verifyMdMetaRegistryPins(registryPath: string): MdMetaRegistryPinReport {
  const absRegistry = resolve(registryPath)
  if (!existsSync(absRegistry)) {
    return {
      valid: false,
      registryPath: absRegistry,
      checkedEntries: 0,
      missingFiles: [absRegistry],
      mismatches: [],
      recipeIds: [],
      blake3Seals: {},
      transferSeal: computeManifestTransferSeal({}),
    }
  }

  const schemasDir = dirname(absRegistry)
  const parsed = MdMetaRegistryPinFileZodSchema.parse(JSON.parse(readFileSync(absRegistry, 'utf8')))

  const entries = parsed.entries ?? []
  const missingFiles: string[] = []
  const mismatches: PinMismatchIssue[] = []
  const recipeIds: string[] = []
  const blake3Seals: Record<string, `b3:${string}`> = {}

  if (parsed.format !== 'md-meta-recipe-registry/v1') {
    mismatches.push({
      file: absRegistry,
      reason: `Unexpected registry format '${parsed.format ?? ''}'`,
    })
  }

  for (const entry of entries) {
    if (entry.id) recipeIds.push(entry.id)
    const rel = String(entry.file ?? '').trim()
    const absFile = resolveInsideRoot(schemasDir, rel)
    if (!absFile) {
      mismatches.push({
        file: rel || String(entry.id ?? '<unknown>'),
        reason: 'Unsafe or escaping relative file path in registry.json',
      })
      continue
    }
    if (!existsSync(absFile)) {
      missingFiles.push(rel)
      continue
    }
    const bytes = readFileSync(absFile)
    const actualSha = sha256Buffer(bytes)
    const actualBytes = bytes.length

    if (!entry.sha256 || !SHA256_HEX_RE.test(entry.sha256)) {
      mismatches.push({
        file: rel,
        reason: 'Missing or invalid 64-hex SHA-256 digest in registry.json',
        ...(entry.sha256 ? { expectedSha256: entry.sha256 } : {}),
        actualSha256: actualSha,
      })
      continue
    }
    if (actualSha !== entry.sha256) {
      mismatches.push({
        file: rel,
        reason: 'SHA-256 digest mismatch',
        expectedSha256: entry.sha256,
        actualSha256: actualSha,
      })
      continue
    }
    if (
      typeof entry.bytes !== 'number' ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0
    ) {
      mismatches.push({
        file: rel,
        reason: 'Missing or invalid byte length in registry.json',
        actualBytes,
      })
      continue
    }
    if (actualBytes !== entry.bytes) {
      mismatches.push({
        file: rel,
        reason: 'Byte length mismatch',
        expectedBytes: entry.bytes,
        actualBytes,
      })
      continue
    }
    blake3Seals[rel] = computeFileTransferSeal(bytes)
  }

  return {
    valid: entries.length > 0 && missingFiles.length === 0 && mismatches.length === 0,
    registryPath: absRegistry,
    checkedEntries: entries.length,
    missingFiles,
    mismatches,
    recipeIds: recipeIds.sort(),
    blake3Seals,
    transferSeal: computeManifestTransferSeal(blake3Seals),
  }
}

/**
 * Verifies a `google-tools` `video-models-consumption-pin/v1` manifest and all vendored files
 * inside `bundleDir` (SHA-256 + byte length fail-closed check).
 */
export function verifyGoogleToolsVendorPin(
  pinPath: string = DEFAULT_GOOGLE_TOOLS_PIN_PATH,
  repoRootOverride?: string,
): GoogleToolsVendorPinReport {
  const absPin = resolve(pinPath)
  if (!existsSync(absPin)) {
    return {
      valid: false,
      pinPath: absPin,
      sourceRepo: 'novel-engine-ts',
      sourceCommit: '',
      shortCommit: '',
      bundleDir: '',
      totalFiles: 0,
      verifiedFiles: 0,
      missingFiles: [absPin],
      mismatches: [],
      blake3Seals: {},
      transferSeal: computeManifestTransferSeal({}),
    }
  }

  const parsed = GoogleToolsVendorPinFileZodSchema.parse(JSON.parse(readFileSync(absPin, 'utf8')))

  const repoRoot = repoRootOverride
    ? resolve(repoRootOverride)
    : resolve(dirname(absPin), '../..')
  const sourceCommit = String(parsed.sourceCommit ?? '')
  const shortCommit = String(parsed.shortCommit ?? '')
  const bundleDirRel = String(parsed.bundleDir ?? '')
  const absBundleDir = resolveInsideRoot(repoRoot, bundleDirRel)

  const missingFiles: string[] = []
  const mismatches: PinMismatchIssue[] = []
  const files = parsed.files ?? []

  if (parsed.format !== 'video-models-consumption-pin/v1') {
    mismatches.push({
      file: absPin,
      reason: `Unexpected pin format '${parsed.format ?? ''}'`,
    })
  }
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) {
    mismatches.push({
      file: absPin,
      reason: `Invalid 40-hex sourceCommit '${sourceCommit}'`,
    })
  }
  if (!absBundleDir || !existsSync(absBundleDir)) {
    missingFiles.push(bundleDirRel || '<bundleDir>')
  }

  let verifiedFiles = 0
  const blake3Seals: Record<string, `b3:${string}`> = {}
  if (absBundleDir && existsSync(absBundleDir)) {
    for (const item of files) {
      const rel = String(item.path ?? '').trim()
      const absTarget = resolveInsideRoot(absBundleDir, rel)
      if (!absTarget) {
        mismatches.push({
          file: rel,
          reason: 'Unsafe or escaping path in pin.files',
        })
        continue
      }
      if (!existsSync(absTarget)) {
        missingFiles.push(rel)
        continue
      }
      const buf = readFileSync(absTarget)
      const actualSha = sha256Buffer(buf)
      if (!item.sha256 || !SHA256_HEX_RE.test(item.sha256)) {
        mismatches.push({
          file: rel,
          reason: 'Missing or invalid 64-hex SHA-256 digest in pin.files',
          ...(item.sha256 ? { expectedSha256: item.sha256 } : {}),
          actualSha256: actualSha,
        })
        continue
      }
      if (actualSha !== item.sha256) {
        mismatches.push({
          file: rel,
          reason: 'SHA-256 digest mismatch',
          expectedSha256: item.sha256,
          actualSha256: actualSha,
        })
        continue
      }
      if (
        typeof item.bytes !== 'number' ||
        !Number.isInteger(item.bytes) ||
        item.bytes < 0
      ) {
        mismatches.push({
          file: rel,
          reason: 'Missing or invalid byte size in pin.files',
          actualBytes: buf.length,
        })
        continue
      }
      if (buf.length !== item.bytes) {
        mismatches.push({
          file: rel,
          reason: 'Byte size mismatch',
          expectedBytes: item.bytes,
          actualBytes: buf.length,
        })
        continue
      }
      blake3Seals[rel] = computeFileTransferSeal(buf)
      verifiedFiles += 1
    }
  }

  return {
    valid:
      files.length > 0 &&
      verifiedFiles === files.length &&
      missingFiles.length === 0 &&
      mismatches.length === 0,
    pinPath: absPin,
    sourceRepo: String(parsed.sourceRepo ?? 'novel-engine-ts'),
    sourceCommit,
    shortCommit,
    bundleDir: absBundleDir ?? bundleDirRel,
    totalFiles: files.length,
    verifiedFiles,
    missingFiles,
    mismatches,
    blake3Seals,
    transferSeal: computeManifestTransferSeal(blake3Seals),
  }
}

/**
 * Verifies L1/L2 file transfers against expected unkeyed 256-bit BLAKE3 seals (`b3:<64-hex>`).
 */
export function verifyArtifactTransferSeals(
  baseDir: string,
  expectedSeals: Readonly<Record<string, string>>,
): ArtifactTransferSealReport {
  const absBase = resolve(baseDir)
  const missingFiles: string[] = []
  const mismatches: {
    file: string
    expected: string
    actual?: string
    reason: string
  }[] = []
  let checkedFiles = 0

  for (const [relPath, expectedSeal] of Object.entries(expectedSeals)) {
    const absFile = resolveInsideRoot(absBase, relPath)
    if (!absFile) {
      mismatches.push({
        file: relPath,
        expected: expectedSeal,
        reason: 'Unsafe or escaping path in transfer seal verification',
      })
      continue
    }
    if (!existsSync(absFile)) {
      missingFiles.push(relPath)
      continue
    }
    checkedFiles += 1
    const verification = verifyFileTransferSeal(absFile, expectedSeal)
    if (!verification.ok) {
      mismatches.push({
        file: relPath,
        expected: verification.expected,
        actual: verification.actual,
        reason: 'BLAKE3 transfer seal mismatch',
      })
    }
  }

  return {
    valid:
      Object.keys(expectedSeals).length === checkedFiles &&
      missingFiles.length === 0 &&
      mismatches.length === 0,
    baseDir: absBase,
    checkedFiles,
    missingFiles,
    mismatches,
  }
}
