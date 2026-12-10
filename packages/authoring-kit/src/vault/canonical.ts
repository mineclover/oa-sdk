import { blake3Unkeyed, formatBlake3Seal } from '../hash-spec-v1-core.js'
import type { Blake3Seal, VaultFileEntry, VaultProvenance } from './types.js'

const TEXT_ENCODER = new TextEncoder()

/**
 * Validates that a relative path inside a Spec Vault commit is safe against
 * path traversal (`..`, `.`, leading `/`, Windows drive prefixes, backslashes, NUL).
 * Zero `node:*` dependencies.
 */
export function assertSafeVaultRelPath(relPath: string): string {
  if (!relPath || relPath.includes('\0')) {
    throw new Error(`UNSAFE_FILE_PATH: empty or NUL path '${relPath}'`)
  }
  if (relPath.includes('\\')) {
    throw new Error(`UNSAFE_FILE_PATH: backslash not permitted in '${relPath}'`)
  }
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) {
    throw new Error(`UNSAFE_FILE_PATH: absolute path not permitted in '${relPath}'`)
  }
  const segments = relPath.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error(`UNSAFE_FILE_PATH: unsafe segment '${seg}' in '${relPath}'`)
    }
  }
  return relPath
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item))
  }
  const obj = value as Record<string, unknown>
  const sortedKeys = Object.keys(obj).sort()
  const out: Record<string, unknown> = {}
  for (const key of sortedKeys) {
    const val = obj[key]
    if (val === undefined) continue
    out[key] = canonicalizeValue(val)
  }
  return out
}

/**
 * Deterministic canonical JSON stringify sorting all plain-object keys lexicographically
 * (bit-identical to Rust `serde_json` `BTreeMap` serialization).
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value))
}

/**
 * Computes canonical BLAKE3 `treeDigest` sorted lexicographically by file path and keys,
 * 100% bit-exact between TypeScript and Rust (`spec-vault-rs`).
 */
export function computeVaultTreeDigest(files: readonly VaultFileEntry[]): Blake3Seal {
  const sorted = [...files].sort((a, b) => (a.path === b.path ? 0 : a.path < b.path ? -1 : 1))
  const items = sorted.map((f) => ({
    digest: f.digest,
    docSeal: f.docSeal ?? null,
    kind: f.kind,
    path: f.path,
    size: f.size,
  }))
  return formatBlake3Seal(blake3Unkeyed(TEXT_ENCODER.encode(canonicalJsonStringify(items))))
}

/**
 * Computes canonical BLAKE3 `commitId` over canonical sorted JSON keys,
 * 100% bit-exact between TypeScript and Rust (`spec-vault-rs`).
 */
export function computeVaultCommitId(header: {
  readonly format: string
  readonly branch: string
  readonly parents: readonly Blake3Seal[]
  readonly message: string
  readonly createdAt: string
  readonly treeDigest: Blake3Seal
  readonly irDigest?: Blake3Seal | null | undefined
  readonly provenance: VaultProvenance
  readonly tags: readonly string[]
}): Blake3Seal {
  const payload = {
    branch: header.branch,
    createdAt: header.createdAt,
    format: header.format,
    irDigest: header.irDigest ?? null,
    message: header.message,
    parents: header.parents,
    provenance: header.provenance,
    tags: header.tags,
    treeDigest: header.treeDigest,
  }
  return formatBlake3Seal(blake3Unkeyed(TEXT_ENCODER.encode(canonicalJsonStringify(payload))))
}
