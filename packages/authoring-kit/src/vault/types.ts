import { z } from 'zod'
import type { AuthoringSpecIr } from '../compiler/ir.js'

export type Blake3Seal = `b3:${string}`
export type RapidHashV3 = `rh3:${string}`

export const SPEC_VAULT_CONFIG_FORMAT = 'spec-vault-config/v1' as const
export const SPEC_VAULT_COMMIT_FORMAT = 'spec-vault-commit/v1' as const
export const SPEC_VAULT_SYNC_PROTOCOL = 'spec-vault-sync/v1' as const

export const VaultRemoteSyncModeZodSchema = z.enum([
  'manual',
  'push-on-commit',
  'mirror',
])

export type VaultRemoteSyncMode = z.infer<typeof VaultRemoteSyncModeZodSchema>

export const VaultRemoteKindZodSchema = z.enum(['http', 'local-dir'])

export type VaultRemoteKind = z.infer<typeof VaultRemoteKindZodSchema>

export const VaultRemoteConfigZodSchema = z.object({
  name: z.string().min(1),
  kind: VaultRemoteKindZodSchema,
  endpoint: z.string().min(1),
  syncMode: VaultRemoteSyncModeZodSchema.default('manual'),
  authEnvVar: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
})

export interface VaultRemoteConfig {
  readonly name: string
  readonly kind: VaultRemoteKind
  readonly endpoint: string
  readonly syncMode: VaultRemoteSyncMode
  readonly authEnvVar?: string | undefined
  readonly timeoutMs?: number | undefined
}

export const VaultConfigZodSchema = z.object({
  format: z.literal(SPEC_VAULT_CONFIG_FORMAT),
  vaultId: z.string().min(1),
  defaultBranch: z.string().min(1),
  createdAt: z.string().min(1),
  workspaceRootHint: z.string().optional(),
  remotes: z.array(VaultRemoteConfigZodSchema).default([]),
})

export interface VaultConfig {
  readonly format: typeof SPEC_VAULT_CONFIG_FORMAT
  readonly vaultId: string
  readonly defaultBranch: string
  readonly createdAt: string
  readonly workspaceRootHint?: string | undefined
  readonly remotes: readonly VaultRemoteConfig[]
}

export const VaultSectionEntryZodSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  hash: z.string().regex(/^rh3:[0-9a-f]{16}$/),
  level: z.number().int().positive(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  byteLength: z.number().int().nonnegative(),
})

export interface VaultSectionEntry {
  readonly id: string
  readonly title: string
  readonly hash: RapidHashV3
  readonly level: number
  readonly startLine: number
  readonly endLine: number
  readonly byteLength: number
}

export const VaultFileKindZodSchema = z.enum([
  'tsp',
  'markdown',
  'json',
  'contract',
  'artifact',
  'other',
])

export type VaultFileKind = z.infer<typeof VaultFileKindZodSchema>

export const VaultFileEntryZodSchema = z.object({
  path: z
    .string()
    .min(1)
    .refine(
      (p) =>
        !p.includes('\0') &&
        !p.includes('\\') &&
        !p.startsWith('/') &&
        !/^[A-Za-z]:/.test(p) &&
        p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'),
      { message: 'Unsafe relative file path in Spec Vault commit entry' },
    ),
  kind: VaultFileKindZodSchema,
  digest: z.string().regex(/^b3:[0-9a-f]{64}$/),
  size: z.number().int().nonnegative(),
  docSeal: z.string().regex(/^b3:[0-9a-f]{64}$/).optional(),
  sections: z.array(VaultSectionEntryZodSchema).optional(),
})

export interface VaultFileEntry {
  readonly path: string
  readonly kind: VaultFileKind
  readonly digest: Blake3Seal
  readonly size: number
  readonly docSeal?: Blake3Seal | undefined
  readonly sections?: readonly VaultSectionEntry[] | undefined
}

export const VaultProvenanceZodSchema = z.object({
  author: z.string().min(1),
  source: z.enum(['cli', 'sdk', 'dag-runtime', 'hitl-draft', 'promotion', 'sync']),
  runId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  langfuseTraceId: z.string().min(1).optional(),
  langfuseTraceUrl: z.string().min(1).optional(),
  tspEntrypoint: z.string().min(1).optional(),
  irHash: z.string().regex(/^b3:[0-9a-f]{64}$/).optional(),
  notes: z.string().optional(),
})

export interface VaultProvenance {
  readonly author: string
  readonly source: 'cli' | 'sdk' | 'dag-runtime' | 'hitl-draft' | 'promotion' | 'sync'
  readonly runId?: string | undefined
  readonly model?: string | undefined
  readonly langfuseTraceId?: string | undefined
  readonly langfuseTraceUrl?: string | undefined
  readonly tspEntrypoint?: string | undefined
  readonly irHash?: Blake3Seal | undefined
  readonly notes?: string | undefined
}

export const VaultCommitRecordZodSchema = z.object({
  format: z.literal(SPEC_VAULT_COMMIT_FORMAT),
  commitId: z.string().regex(/^b3:[0-9a-f]{64}$/),
  branch: z.string().min(1),
  parents: z.array(z.string().regex(/^b3:[0-9a-f]{64}$/)),
  message: z.string().min(1),
  createdAt: z.string().min(1),
  treeDigest: z.string().regex(/^b3:[0-9a-f]{64}$/),
  irDigest: z.string().regex(/^b3:[0-9a-f]{64}$/).optional(),
  files: z.array(VaultFileEntryZodSchema),
  provenance: VaultProvenanceZodSchema,
  tags: z.array(z.string().min(1)).default([]),
})

export interface VaultCommitRecord {
  readonly format: typeof SPEC_VAULT_COMMIT_FORMAT
  readonly commitId: Blake3Seal
  readonly branch: string
  readonly parents: readonly Blake3Seal[]
  readonly message: string
  readonly createdAt: string
  readonly treeDigest: Blake3Seal
  readonly irDigest?: Blake3Seal | undefined
  readonly files: readonly VaultFileEntry[]
  readonly provenance: VaultProvenance
  readonly tags: readonly string[]
}

export const VaultRefKindZodSchema = z.enum(['branch', 'tag', 'remote-tracking'])

export type VaultRefKind = z.infer<typeof VaultRefKindZodSchema>

export const VaultRefRecordZodSchema = z.object({
  name: z.string().min(1),
  kind: VaultRefKindZodSchema,
  commitId: z.string().regex(/^b3:[0-9a-f]{64}$/),
  updatedAt: z.string().min(1),
})

export interface VaultRefRecord {
  readonly name: string
  readonly kind: VaultRefKind
  readonly commitId: Blake3Seal
  readonly updatedAt: string
}

export interface VaultCasRefResult {
  readonly ok: boolean
  readonly name: string
  readonly kind: VaultRefKind
  readonly previousCommitId: Blake3Seal | null
  readonly commitId: Blake3Seal
  readonly errorCode?: 'CAS_MISMATCH' | undefined
}

export interface VaultIntegrityIssue {
  readonly code:
    | 'MISSING_BLOB'
    | 'BLOB_HASH_MISMATCH'
    | 'MISSING_IR_BLOB'
    | 'ORPHAN_REF'
    | 'BROKEN_PARENT'
    | 'SECTION_SEAL_MISMATCH'
    | 'TREE_DIGEST_MISMATCH'
    | 'COMMIT_ID_MISMATCH'
    | 'UNSAFE_FILE_PATH'
  readonly target: string
  readonly detail: string
}

export interface VaultIntegrityReport {
  readonly ok: boolean
  readonly checkedCommits: number
  readonly checkedBlobs: number
  readonly checkedRefs: number
  readonly issues: readonly VaultIntegrityIssue[]
}

export interface VaultGcReport {
  readonly dryRun: boolean
  readonly keptCommits: number
  readonly keptBlobs: number
  readonly prunedBlobs: number
  readonly reclaimedBytes: number
  readonly prunedDigests: readonly Blake3Seal[]
}

export type VaultIrChangeSeverity = 'breaking' | 'additive' | 'non-breaking'

export type VaultIrChangeCode =
  | 'MODEL_ADDED'
  | 'MODEL_REMOVED'
  | 'RECIPE_ADDED'
  | 'RECIPE_REMOVED'
  | 'FIELD_ADDED'
  | 'REQUIRED_FIELD_ADDED'
  | 'FIELD_REMOVED'
  | 'FIELD_MADE_REQUIRED'
  | 'FIELD_MADE_OPTIONAL'
  | 'FIELD_TYPE_CHANGED'
  | 'ENUM_VALUE_ADDED'
  | 'ENUM_VALUE_REMOVED'
  | 'PATTERN_CHANGED'
  | 'PROSE_SLOT_ADDED'
  | 'PROSE_SLOT_REMOVED'
  | 'PROSE_SLOT_MADE_REQUIRED'
  | 'PROSE_SLOT_MADE_OPTIONAL'
  | 'REF_TARGET_ADDED'
  | 'REF_TARGET_REMOVED'
  | 'ROLE_CHANGED'

export interface VaultIrChangeItem {
  readonly code: VaultIrChangeCode
  readonly severity: VaultIrChangeSeverity
  readonly target: string
  readonly detail: string
}

export interface VaultIrDiffReport {
  readonly baseIrHash: Blake3Seal | null
  readonly nextIrHash: Blake3Seal | null
  readonly hasChanges: boolean
  readonly breakingCount: number
  readonly additiveCount: number
  readonly nonBreakingCount: number
  readonly recommendedBump: 'major' | 'minor' | 'patch' | 'none'
  readonly changes: readonly VaultIrChangeItem[]
}

export interface VaultSectionDiffItem {
  readonly id: string
  readonly title: string
  readonly status: 'added' | 'removed' | 'modified' | 'unchanged'
  readonly baseHash?: RapidHashV3 | undefined
  readonly nextHash?: RapidHashV3 | undefined
}

export interface VaultFileDiffItem {
  readonly path: string
  readonly status: 'added' | 'removed' | 'modified'
  readonly baseDigest?: Blake3Seal | undefined
  readonly nextDigest?: Blake3Seal | undefined
  readonly sectionDiffs?: readonly VaultSectionDiffItem[] | undefined
}

export interface VaultCommitDiffReport {
  readonly baseRef: string
  readonly targetRef: string
  readonly baseCommitId: Blake3Seal | null
  readonly targetCommitId: Blake3Seal
  readonly fileDiffs: readonly VaultFileDiffItem[]
  readonly irDiff: VaultIrDiffReport | null
}

export interface VaultRemoteSyncOutcome {
  readonly remote: string
  readonly action: 'push' | 'pull' | 'fetch' | 'sync'
  readonly status:
    | 'synced'
    | 'up-to-date'
    | 'fast-forwarded'
    | 'deferred-offline'
    | 'conflict'
  readonly localCommitId: Blake3Seal | null
  readonly remoteCommitId: Blake3Seal | null
  readonly uploadedBlobs: number
  readonly downloadedBlobs: number
  readonly uploadedCommits: number
  readonly downloadedCommits: number
  readonly detail?: string | undefined
}

export interface VaultStatusReport {
  readonly branch: string
  readonly headCommitId: Blake3Seal | null
  readonly workspaceDirty: boolean
  readonly added: readonly string[]
  readonly modified: readonly string[]
  readonly removed: readonly string[]
  readonly trackedFiles: number
  readonly workspaceFiles: number
  readonly remotes: readonly VaultRemoteConfig[]
}

export interface VaultSectionMatch {
  readonly commitId: Blake3Seal
  readonly branch: string
  readonly createdAt: string
  readonly filePath: string
  readonly section: VaultSectionEntry
}

export interface SpecVaultBlobStore {
  hasBlob(digest: Blake3Seal): Promise<boolean>
  putBlob(bytes: Uint8Array, expectedDigest?: Blake3Seal): Promise<Blake3Seal>
  getBlob(digest: Blake3Seal): Promise<Uint8Array | null>
  listBlobDigests(): Promise<readonly Blake3Seal[]>
  deleteBlob(digest: Blake3Seal): Promise<boolean>
  statBlobSize(digest: Blake3Seal): Promise<number | null>
}

export interface SpecVaultStore extends SpecVaultBlobStore {
  readonly protocolVersion: typeof SPEC_VAULT_SYNC_PROTOCOL
  close(): Promise<void> | void
  getCommit(commitId: Blake3Seal): Promise<VaultCommitRecord | null>
  putCommit(commit: VaultCommitRecord): Promise<void>
  deleteCommits?(commitIds: readonly Blake3Seal[]): Promise<number>
  listCommits(options?: {
    readonly branch?: string | undefined
    readonly limit?: number | undefined
  }): Promise<readonly VaultCommitRecord[]>
  getAncestors(commitId: Blake3Seal): Promise<readonly Blake3Seal[]>
  getRef(name: string): Promise<VaultRefRecord | null>
  listRefs(kind?: VaultRefKind): Promise<readonly VaultRefRecord[]>
  updateRefCas(input: {
    readonly name: string
    readonly kind: VaultRefKind
    readonly commitId: Blake3Seal
    readonly expectedCommitId: Blake3Seal | null
  }): Promise<VaultCasRefResult>
  deleteRef(name: string): Promise<boolean>
  findSectionsByHash(hash: RapidHashV3): Promise<readonly VaultSectionMatch[]>
  getMeta(key: string): Promise<string | null>
  setMeta(key: string, value: string): Promise<void>
  putIrSnapshot?(ir: AuthoringSpecIr, digest: Blake3Seal): Promise<void>
}

export interface SpecVaultRemoteTransport {
  readonly remoteName: string
  readonly kind: VaultRemoteKind
  readonly endpoint: string
  health(): Promise<{ readonly ok: boolean; readonly protocol: string; readonly refs: number }>
  listRefs(): Promise<readonly VaultRefRecord[]>
  getRef(name: string): Promise<VaultRefRecord | null>
  findMissingBlobs(digests: readonly Blake3Seal[]): Promise<readonly Blake3Seal[]>
  putBlob(digest: Blake3Seal, bytes: Uint8Array): Promise<void>
  getBlob(digest: Blake3Seal): Promise<Uint8Array | null>
  putCommit(commit: VaultCommitRecord): Promise<void>
  getCommit(commitId: Blake3Seal): Promise<VaultCommitRecord | null>
  getAncestors(commitId: Blake3Seal): Promise<readonly Blake3Seal[]>
  updateRefCas(input: {
    readonly name: string
    readonly kind: VaultRefKind
    readonly commitId: Blake3Seal
    readonly expectedCommitId: Blake3Seal | null
  }): Promise<VaultCasRefResult>
}
