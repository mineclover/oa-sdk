import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { AuthoringSpecIrZodSchema as RawAuthoringSpecIrZodSchema, type AuthoringSpecIr } from '../compiler/ir.js'

const Utf8TextZodSchema = z.string()
const AuthoringSpecIrZodSchema = z.custom<AuthoringSpecIr>(
  (value): value is AuthoringSpecIr => RawAuthoringSpecIrZodSchema.safeParse(value).success,
  { message: 'Invalid authoring-tsp-ir/v1 payload' },
)
import { inspectAuthoringSpecIr } from '../compiler/index.js'
import { blake3Unkeyed, formatBlake3Seal } from '../hash-spec-v1-core.js'
import {
  parseMarkdownSectionsWithSpans,
  scanWorkspace,
  sealMarkdownWithSpans,
} from '../scanner.js'
import {
  assertSafeVaultRelPath,
  computeVaultCommitId,
  computeVaultTreeDigest,
} from './canonical.js'
import { diffAuthoringSpecIr, diffVaultCommits } from './diff.js'
import { LocalSpecVaultStore } from './local-store.js'
import {
  DirectSpecVaultRemoteTransport,
  HttpSpecVaultRemoteTransport,
  VaultRemoteUnavailableError,
} from './remote.js'
import {
  type Blake3Seal,
  SPEC_VAULT_COMMIT_FORMAT,
  SPEC_VAULT_CONFIG_FORMAT,
  type SpecVaultRemoteTransport,
  type SpecVaultStore,
  type VaultCommitDiffReport,
  type VaultCommitRecord,
  type VaultConfig,
  VaultConfigZodSchema,
  type VaultFileEntry,
  type VaultGcReport,
  type VaultIntegrityIssue,
  type VaultIntegrityReport,
  type VaultProvenance,
  type VaultRefRecord,
  type VaultRemoteConfig,
  type VaultRemoteSyncOutcome,
  type VaultStatusReport,
} from './types.js'

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

function branchRefName(branch: string): string {
  return branch.startsWith('heads/') ? branch : `heads/${branch}`
}

function tagRefName(tag: string): string {
  return tag.startsWith('tags/') ? tag : `tags/${tag}`
}

function remoteTrackingRefName(remoteName: string, branch: string): string {
  const cleanBranch = branch.replace(/^heads\//, '')
  return `remotes/${remoteName}/${cleanBranch}`
}

export interface InitSpecVaultOptions {
  readonly workspaceDir: string
  readonly vaultDir?: string | undefined
  readonly defaultBranch?: string | undefined
  readonly force?: boolean | undefined
}

export interface OpenSpecVaultOptions {
  readonly workspaceDir: string
  readonly vaultDir?: string | undefined
  readonly remoteTransports?: readonly SpecVaultRemoteTransport[] | undefined
}

export interface CommitWorkspaceOptions {
  readonly message: string
  readonly branch?: string | undefined
  readonly author?: string | undefined
  readonly source?: VaultProvenance['source'] | undefined
  readonly runId?: string | undefined
  readonly model?: string | undefined
  readonly langfuseTraceId?: string | undefined
  readonly langfuseTraceUrl?: string | undefined
  readonly notes?: string | undefined
  readonly tspEntrypoint?: string | undefined
  readonly rejectBreaking?: boolean | undefined
  readonly tags?: readonly string[] | undefined
  readonly exclude?: readonly string[] | undefined
  readonly createdAt?: string | undefined
  readonly skipRemoteSync?: boolean | undefined
  readonly workspaceDirOverride?: string | undefined
  readonly extraParents?: readonly Blake3Seal[] | undefined
}

export interface RestoreSnapshotOptions {
  readonly ref?: string | undefined
  readonly commitId?: Blake3Seal | undefined
  readonly paths?: readonly string[] | undefined
  readonly filePath?: string | undefined
  readonly sectionId?: string | undefined
  readonly targetWorkspaceDir?: string | undefined
  readonly cleanExtraFiles?: boolean | undefined
}

/**
 * High-level controller for a Local-First `.spec-vault` repository with optional
 * simultaneous remote sync over `SpecVaultRemoteTransport`.
 */
export class SpecVaultManager {
  readonly workspaceDir: string
  readonly vaultDir: string
  readonly configPath: string
  readonly store: SpecVaultStore
  private config: VaultConfig
  private readonly customTransports = new Map<string, SpecVaultRemoteTransport>()

  constructor(params: {
    readonly workspaceDir: string
    readonly vaultDir: string
    readonly configPath: string
    readonly store: SpecVaultStore
    readonly config: VaultConfig
    readonly remoteTransports?: readonly SpecVaultRemoteTransport[] | undefined
  }) {
    this.workspaceDir = path.resolve(params.workspaceDir)
    this.vaultDir = path.resolve(params.vaultDir)
    this.configPath = path.resolve(params.configPath)
    this.store = params.store
    this.config = params.config
    for (const transport of params.remoteTransports ?? []) {
      this.customTransports.set(transport.remoteName, transport)
    }
  }

  close(): Promise<void> | void {
    return this.store.close()
  }

  getConfig(): VaultConfig {
    return this.config
  }

  private saveConfig(): void {
    writeFileSync(this.configPath, JSON.stringify(this.config, null, 2) + '\n', 'utf8')
  }

  registerTransport(transport: SpecVaultRemoteTransport): void {
    this.customTransports.set(transport.remoteName, transport)
  }

  async addRemote(remote: VaultRemoteConfig): Promise<VaultConfig> {
    const filtered = this.config.remotes.filter((r) => r.name !== remote.name)
    this.config = {
      ...this.config,
      remotes: [...filtered, remote],
    }
    this.saveConfig()
    return this.config
  }

  listRemotes(): readonly VaultRemoteConfig[] {
    return this.config.remotes
  }

  private resolveRemoteConfig(name?: string): VaultRemoteConfig {
    if (name) {
      const hit = this.config.remotes.find((r) => r.name === name)
      if (!hit) {
        throw new Error(`Unknown vault remote '${name}'.`)
      }
      return hit
    }
    const first = this.config.remotes[0]
    if (!first) {
      throw new Error('No remotes configured in this Spec Vault.')
    }
    return first
  }

  private createTransport(remote: VaultRemoteConfig): {
    readonly transport: SpecVaultRemoteTransport
    readonly dispose?: (() => Promise<void> | void) | undefined
  } {
    const custom = this.customTransports.get(remote.name)
    if (custom) {
      return { transport: custom }
    }
    if (remote.kind === 'local-dir') {
      const store = new LocalSpecVaultStore(path.resolve(remote.endpoint))
      return {
        transport: new DirectSpecVaultRemoteTransport({
          remoteName: remote.name,
          endpoint: remote.endpoint,
          store,
          kind: 'local-dir',
        }),
        dispose: () => store.close(),
      }
    }
    const authToken = remote.authEnvVar ? process.env[remote.authEnvVar] : undefined
    return {
      transport: new HttpSpecVaultRemoteTransport({
        remoteName: remote.name,
        endpoint: remote.endpoint,
        authToken,
        timeoutMs: remote.timeoutMs,
      }),
    }
  }

  async getActiveBranch(): Promise<string> {
    const metaBranch = await this.store.getMeta('activeBranch')
    return metaBranch ?? this.config.defaultBranch
  }

  async resolveRef(refOrId: string): Promise<VaultCommitRecord | null> {
    if (/^b3:[0-9a-f]{64}$/.test(refOrId)) {
      return this.store.getCommit(refOrId as Blake3Seal)
    }
    if (refOrId === 'HEAD') {
      const branch = await this.getActiveBranch()
      const ref = await this.store.getRef(branchRefName(branch))
      return ref ? this.store.getCommit(ref.commitId) : null
    }
    const direct = await this.store.getRef(refOrId)
    if (direct) return this.store.getCommit(direct.commitId)

    const asHead = await this.store.getRef(branchRefName(refOrId))
    if (asHead) return this.store.getCommit(asHead.commitId)

    const asTag = await this.store.getRef(tagRefName(refOrId))
    if (asTag) return this.store.getCommit(asTag.commitId)

    return null
  }

  async resolveCommitId(refOrId: string): Promise<Blake3Seal | null> {
    if (/^b3:[0-9a-f]{64}$/.test(refOrId)) {
      return refOrId as Blake3Seal
    }
    if (refOrId === 'HEAD') {
      const branch = await this.getActiveBranch()
      const ref = await this.store.getRef(branchRefName(branch))
      return ref?.commitId ?? null
    }
    const direct = await this.store.getRef(refOrId)
    if (direct) return direct.commitId
    const asHead = await this.store.getRef(branchRefName(refOrId))
    if (asHead) return asHead.commitId
    const asTag = await this.store.getRef(tagRefName(refOrId))
    if (asTag) return asTag.commitId
    return null
  }

  private async loadIrFromCommit(
    commit: VaultCommitRecord | null,
  ): Promise<AuthoringSpecIr | null> {
    if (!commit?.irDigest) return null
    const bytes = await this.store.getBlob(commit.irDigest)
    if (!bytes) return null
    const text = Utf8TextZodSchema.parse(TEXT_DECODER.decode(bytes))
    return AuthoringSpecIrZodSchema.parse(JSON.parse(text))
  }

  async createBranch(branch: string, fromRef = 'HEAD'): Promise<VaultRefRecord> {
    const commitId = await this.resolveCommitId(fromRef)
    if (!commitId) {
      throw new Error(`Cannot create branch '${branch}': source ref '${fromRef}' has no commit.`)
    }
    const refName = branchRefName(branch)
    const cas = await this.store.updateRefCas({
      name: refName,
      kind: 'branch',
      commitId,
      expectedCommitId: null,
    })
    if (!cas.ok) {
      throw new Error(`Branch '${branch}' already exists at ${cas.previousCommitId}.`)
    }
    return (await this.store.getRef(refName))!
  }

  async checkoutBranch(branch: string, options?: { readonly restoreFiles?: boolean | undefined }): Promise<void> {
    await this.store.setMeta('activeBranch', branch)
    if (options?.restoreFiles) {
      const commitId = await this.resolveCommitId(branchRefName(branch))
      if (commitId) {
        await this.restoreSnapshot({ commitId })
      }
    }
  }

  async createTag(tagName: string, targetRef = 'HEAD'): Promise<VaultRefRecord> {
    const commitId = await this.resolveCommitId(targetRef)
    if (!commitId) {
      throw new Error(`Cannot create tag '${tagName}': target '${targetRef}' has no commit.`)
    }
    const name = tagRefName(tagName)
    const existing = await this.store.getRef(name)
    if (existing) {
      throw new Error(`Tag '${tagName}' already exists at ${existing.commitId}.`)
    }
    await this.store.updateRefCas({
      name,
      kind: 'tag',
      commitId,
      expectedCommitId: null,
    })
    return (await this.store.getRef(name))!
  }

  async commitWorkspace(options: CommitWorkspaceOptions): Promise<{
    readonly commit: VaultCommitRecord
    readonly ir: AuthoringSpecIr | null
    readonly remoteOutcomes: readonly VaultRemoteSyncOutcome[]
  }> {
    const branch = options.branch ?? (await this.getActiveBranch())
    const refName = branchRefName(branch)
    const existingRef = await this.store.getRef(refName)
    const parentCommitId = existingRef?.commitId ?? null
    const parentCommit = parentCommitId ? await this.store.getCommit(parentCommitId) : null

    const scanDir = options.workspaceDirOverride
      ? path.resolve(options.workspaceDirOverride)
      : this.workspaceDir
    const scanResult = scanWorkspace({
      workspaceDir: scanDir,
      cachePath: options.workspaceDirOverride
        ? undefined
        : path.join(this.vaultDir, 'scan-cache.json'),
      exclude: options.exclude,
      includeBytes: true,
    })
    const files: VaultFileEntry[] = [...scanResult.manifest.files]
    for (const entry of files) {
      const bytes = scanResult.fileBytes?.get(entry.path)
      if (bytes) {
        await this.store.putBlob(bytes, entry.digest)
      }
    }

    let ir: AuthoringSpecIr | null = null
    let irDigest: Blake3Seal | undefined

    if (options.tspEntrypoint) {
      const candidateAbs = path.resolve(scanDir, options.tspEntrypoint)
      const entrypointAbs = existsSync(candidateAbs)
        ? candidateAbs
        : path.resolve(this.workspaceDir, options.tspEntrypoint)
      const inspected = await inspectAuthoringSpecIr({ entrypoint: entrypointAbs })
      ir = inspected.ir
      irDigest = await this.store.putBlob(TEXT_ENCODER.encode(JSON.stringify(ir, null, 2)))

      if (options.rejectBreaking && parentCommit?.irDigest) {
        const parentIr = await this.loadIrFromCommit(parentCommit)
        const irDiff = diffAuthoringSpecIr(parentIr, ir)
        if (irDiff.breakingCount > 0) {
          const summary = irDiff.changes
            .filter((c) => c.severity === 'breaking')
            .map((c) => `[${c.code}] ${c.target}: ${c.detail}`)
            .join('; ')
          throw new Error(
            `Breaking TypeSpec IR changes rejected (${irDiff.breakingCount}): ${summary}`,
          )
        }
      }
    }

    const treeDigest = computeVaultTreeDigest(files)

    const parentSet = new Set<Blake3Seal>()
    if (parentCommitId) parentSet.add(parentCommitId)
    for (const extra of options.extraParents ?? []) {
      parentSet.add(extra)
    }
    const parents: readonly Blake3Seal[] = Array.from(parentSet)
    const createdAt = options.createdAt ?? new Date().toISOString()
    const provenance: VaultProvenance = {
      author: options.author ?? process.env.USER ?? 'authoring-kit',
      source: options.source ?? 'sdk',
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.langfuseTraceId !== undefined
        ? { langfuseTraceId: options.langfuseTraceId }
        : {}),
      ...(options.langfuseTraceUrl !== undefined
        ? { langfuseTraceUrl: options.langfuseTraceUrl }
        : {}),
      ...(options.tspEntrypoint !== undefined
        ? { tspEntrypoint: options.tspEntrypoint }
        : {}),
      ...(irDigest !== undefined ? { irHash: irDigest } : {}),
      ...(options.notes !== undefined ? { notes: options.notes } : {}),
    }

    const tags = [...(options.tags ?? [])]
    const commitId = computeVaultCommitId({
      format: SPEC_VAULT_COMMIT_FORMAT,
      branch,
      parents,
      message: options.message,
      createdAt,
      treeDigest,
      irDigest,
      provenance,
      tags,
    })

    const commit: VaultCommitRecord = {
      format: SPEC_VAULT_COMMIT_FORMAT,
      commitId,
      branch,
      parents,
      message: options.message,
      createdAt,
      treeDigest,
      ...(irDigest !== undefined ? { irDigest } : {}),
      files,
      provenance,
      tags,
    }

    await this.store.putCommit(commit)
    const cas = await this.store.updateRefCas({
      name: refName,
      kind: 'branch',
      commitId,
      expectedCommitId: parentCommitId,
    })
    if (!cas.ok) {
      throw new Error(
        `Failed to advance branch '${branch}': CAS mismatch (expected ${parentCommitId}, got ${cas.previousCommitId}).`,
      )
    }
    await this.store.setMeta('activeBranch', branch)

    for (const tag of tags) {
      const tName = tagRefName(tag)
      const existingTag = await this.store.getRef(tName)
      await this.store.updateRefCas({
        name: tName,
        kind: 'tag',
        commitId,
        expectedCommitId: existingTag?.commitId ?? null,
      })
    }

    const remoteOutcomes: VaultRemoteSyncOutcome[] = []
    if (!options.skipRemoteSync) {
      for (const remote of this.config.remotes) {
        if (remote.syncMode === 'manual') continue
        try {
          const outcome = await this.push({ remote: remote.name, branch })
          remoteOutcomes.push(outcome)
          if (remote.syncMode === 'mirror' && outcome.status === 'conflict') {
            throw new Error(
              `Mirror remote '${remote.name}' conflict on branch '${branch}': ${outcome.detail ?? 'CONFLICT_DIVERGED_REF'}`,
            )
          }
        } catch (error) {
          if (remote.syncMode === 'push-on-commit' && error instanceof VaultRemoteUnavailableError) {
            remoteOutcomes.push({
              remote: remote.name,
              action: 'push',
              status: 'deferred-offline',
              localCommitId: commit.commitId,
              remoteCommitId: null,
              uploadedBlobs: 0,
              downloadedBlobs: 0,
              uploadedCommits: 0,
              downloadedCommits: 0,
              detail: error.message,
            })
          } else {
            throw error
          }
        }
      }
    }

    return { commit, ir, remoteOutcomes }
  }

  async promoteRef(params: {
    readonly sourceRef: string
    readonly targetBranch: string
    readonly message: string
    readonly author?: string | undefined
    readonly runId?: string | undefined
    readonly langfuseTraceId?: string | undefined
    readonly notes?: string | undefined
  }): Promise<{
    readonly commit: VaultCommitRecord
    readonly remoteOutcomes: readonly VaultRemoteSyncOutcome[]
  }> {
    const sourceCommit = await this.resolveRef(params.sourceRef)
    if (!sourceCommit) {
      throw new Error(`Source ref '${params.sourceRef}' does not resolve to a commit.`)
    }
    const targetRefName = branchRefName(params.targetBranch)
    const targetExisting = await this.store.getRef(targetRefName)
    const targetParent = targetExisting?.commitId ?? null
    const parents: Blake3Seal[] = targetParent
      ? targetParent === sourceCommit.commitId
        ? [targetParent]
        : [targetParent, sourceCommit.commitId]
      : [sourceCommit.commitId]

    const createdAt = new Date().toISOString()
    const provenance: VaultProvenance = {
      author: params.author ?? sourceCommit.provenance.author,
      source: 'promotion',
      ...(params.runId ?? sourceCommit.provenance.runId
        ? { runId: params.runId ?? sourceCommit.provenance.runId }
        : {}),
      ...(params.langfuseTraceId ?? sourceCommit.provenance.langfuseTraceId
        ? { langfuseTraceId: params.langfuseTraceId ?? sourceCommit.provenance.langfuseTraceId }
        : {}),
      ...(sourceCommit.provenance.tspEntrypoint
        ? { tspEntrypoint: sourceCommit.provenance.tspEntrypoint }
        : {}),
      ...(sourceCommit.irDigest ? { irHash: sourceCommit.irDigest } : {}),
      notes:
        params.notes ??
        `Promoted ${params.sourceRef} (${sourceCommit.commitId}) -> ${params.targetBranch}`,
    }

    const commitId = computeVaultCommitId({
      format: SPEC_VAULT_COMMIT_FORMAT,
      branch: params.targetBranch,
      parents,
      message: params.message,
      createdAt,
      treeDigest: sourceCommit.treeDigest,
      irDigest: sourceCommit.irDigest,
      provenance,
      tags: [],
    })

    const promotedCommit: VaultCommitRecord = {
      format: SPEC_VAULT_COMMIT_FORMAT,
      commitId,
      branch: params.targetBranch,
      parents,
      message: params.message,
      createdAt,
      treeDigest: sourceCommit.treeDigest,
      ...(sourceCommit.irDigest !== undefined ? { irDigest: sourceCommit.irDigest } : {}),
      files: sourceCommit.files,
      provenance,
      tags: [],
    }

    await this.store.putCommit(promotedCommit)
    const cas = await this.store.updateRefCas({
      name: targetRefName,
      kind: 'branch',
      commitId,
      expectedCommitId: targetParent,
    })
    if (!cas.ok) {
      throw new Error(
        `Failed to promote to '${params.targetBranch}': CAS mismatch (got ${cas.previousCommitId}).`,
      )
    }

    const remoteOutcomes: VaultRemoteSyncOutcome[] = []
    for (const remote of this.config.remotes) {
      if (remote.syncMode === 'manual') continue
      try {
        const outcome = await this.push({ remote: remote.name, branch: params.targetBranch })
        remoteOutcomes.push(outcome)
        if (remote.syncMode === 'mirror' && outcome.status === 'conflict') {
          throw new Error(
            `Mirror remote '${remote.name}' conflict on branch '${params.targetBranch}': ${outcome.detail ?? 'CONFLICT_DIVERGED_REF'}`,
          )
        }
      } catch (error) {
        if (remote.syncMode === 'push-on-commit' && error instanceof VaultRemoteUnavailableError) {
          remoteOutcomes.push({
            remote: remote.name,
            action: 'push',
            status: 'deferred-offline',
            localCommitId: promotedCommit.commitId,
            remoteCommitId: null,
            uploadedBlobs: 0,
            downloadedBlobs: 0,
            uploadedCommits: 0,
            downloadedCommits: 0,
            detail: error.message,
          })
        } else {
          throw error
        }
      }
    }

    return { commit: promotedCommit, remoteOutcomes }
  }

  async status(options?: { readonly branch?: string | undefined; readonly exclude?: readonly string[] | undefined }): Promise<VaultStatusReport> {
    const branch = options?.branch ?? (await this.getActiveBranch())
    const ref = await this.store.getRef(branchRefName(branch))
    const headCommit = ref ? await this.store.getCommit(ref.commitId) : null

    const tracked = new Map((headCommit?.files ?? []).map((f) => [f.path, f.digest]))
    const scanResult = scanWorkspace({
      workspaceDir: this.workspaceDir,
      cachePath: path.join(this.vaultDir, 'scan-cache.json'),
      exclude: options?.exclude,
    })
    const scannedFiles = scanResult.manifest.files
    const currentSet = new Set(scannedFiles.map((f) => f.path))

    const added: string[] = []
    const modified: string[] = []
    const removed: string[] = []

    for (const file of scannedFiles) {
      const prevDigest = tracked.get(file.path)
      if (!prevDigest) {
        added.push(file.path)
      } else if (prevDigest !== file.digest) {
        modified.push(file.path)
      }
    }

    for (const rel of tracked.keys()) {
      if (!currentSet.has(rel)) {
        removed.push(rel)
      }
    }

    return {
      branch,
      headCommitId: ref?.commitId ?? null,
      workspaceDirty: added.length > 0 || modified.length > 0 || removed.length > 0,
      added,
      modified,
      removed,
      trackedFiles: tracked.size,
      workspaceFiles: scannedFiles.length,
      remotes: this.config.remotes,
    }
  }

  async log(options?: { readonly branch?: string | undefined; readonly limit?: number | undefined }): Promise<readonly VaultCommitRecord[]> {
    return this.store.listCommits(options)
  }

  async diffRefs(baseRef: string, targetRef: string): Promise<VaultCommitDiffReport> {
    const baseCommit = await this.resolveRef(baseRef)
    const targetCommit = await this.resolveRef(targetRef)
    if (!targetCommit) {
      throw new Error(`Target ref '${targetRef}' does not resolve to any commit.`)
    }
    const baseIr = await this.loadIrFromCommit(baseCommit)
    const targetIr = await this.loadIrFromCommit(targetCommit)
    return diffVaultCommits({
      baseRef,
      targetRef,
      baseCommit,
      targetCommit,
      ...(baseIr !== null || targetIr !== null ? { baseIr, targetIr } : {}),
    })
  }

  async restoreSnapshot(options: RestoreSnapshotOptions): Promise<{
    readonly commitId: Blake3Seal
    readonly restoredPaths: readonly string[]
    readonly restoredSection?: { readonly filePath: string; readonly sectionId: string } | undefined
  }> {
    const commit = options.commitId
      ? await this.store.getCommit(options.commitId)
      : await this.resolveRef(options.ref ?? 'HEAD')
    if (!commit) {
      throw new Error(
        `Cannot resolve snapshot '${options.commitId ?? options.ref ?? 'HEAD'}'.`,
      )
    }

    const targetDir = path.resolve(options.targetWorkspaceDir ?? this.workspaceDir)
    mkdirSync(targetDir, { recursive: true })
    const resolveSafeDest = (relPath: string): string => {
      const cleanRel = assertSafeVaultRelPath(relPath)
      const destAbs = path.resolve(targetDir, cleanRel)
      if (!destAbs.startsWith(`${targetDir}${path.sep}`)) {
        throw new Error(`UNSAFE_FILE_PATH: '${relPath}' escapes target workspace '${targetDir}'`)
      }
      return destAbs
    }

    if (options.filePath && options.sectionId) {
      assertSafeVaultRelPath(options.filePath)
      const fileEntry = commit.files.find((f) => f.path === options.filePath)
      if (!fileEntry) {
        throw new Error(`File '${options.filePath}' does not exist in commit ${commit.commitId}.`)
      }
      const bytes = await this.store.getBlob(fileEntry.digest)
      if (!bytes) {
        throw new Error(`Blob '${fileEntry.digest}' for '${options.filePath}' missing from CAS.`)
      }
      const histText = Utf8TextZodSchema.parse(TEXT_DECODER.decode(bytes))
      const histSpans = parseMarkdownSectionsWithSpans(histText)
      const targetHistSpan = histSpans.find((s) => s.id === options.sectionId)
      if (!targetHistSpan) {
        throw new Error(
          `Section '${options.sectionId}' not found in '${options.filePath}' at commit ${commit.commitId}.`,
        )
      }
      const histLines = histText.replace(/\r\n?/g, '\n').split('\n')
      const historicalSectionText = histLines
        .slice(targetHistSpan.startLine - 1, targetHistSpan.endLine)
        .join('\n')

      const destAbs = resolveSafeDest(options.filePath)
      if (!existsSync(destAbs)) {
        mkdirSync(path.dirname(destAbs), { recursive: true })
        writeFileSync(destAbs, histText, 'utf8')
        return {
          commitId: commit.commitId,
          restoredPaths: [options.filePath],
          restoredSection: { filePath: options.filePath, sectionId: options.sectionId },
        }
      }

      const currentText = readFileSync(destAbs, 'utf8').replace(/\r\n?/g, '\n')
      const currentSpans = parseMarkdownSectionsWithSpans(currentText)
      const currentSpan =
        currentSpans.find((s) => s.id === options.sectionId) ??
        currentSpans.find((s) => s.title === targetHistSpan.title)

      const currentLines = currentText.split('\n')
      let updatedText: string
      if (currentSpan) {
        const before = currentLines.slice(0, currentSpan.startLine - 1)
        const after = currentLines.slice(currentSpan.endLine)
        updatedText = [...before, historicalSectionText, ...after].join('\n')
      } else {
        updatedText = `${currentText.trimEnd()}\n\n${historicalSectionText}\n`
      }
      writeFileSync(destAbs, updatedText, 'utf8')
      return {
        commitId: commit.commitId,
        restoredPaths: [options.filePath],
        restoredSection: { filePath: options.filePath, sectionId: options.sectionId },
      }
    }

    const filterSet = options.paths ? new Set(options.paths) : null
    const restoredPaths: string[] = []
    for (const file of commit.files) {
      if (filterSet && !filterSet.has(file.path)) continue
      const blob = await this.store.getBlob(file.digest)
      if (!blob) {
        throw new Error(`Blob '${file.digest}' for '${file.path}' missing from CAS.`)
      }
      const destAbs = resolveSafeDest(file.path)
      mkdirSync(path.dirname(destAbs), { recursive: true })
      writeFileSync(destAbs, blob)
      restoredPaths.push(file.path)
    }

    if (options.cleanExtraFiles && !filterSet) {
      const expected = new Set(commit.files.map((f) => f.path))
      const existingScan = scanWorkspace({ workspaceDir: targetDir, noCache: true })
      for (const existing of existingScan.manifest.files) {
        if (!expected.has(existing.path)) {
          rmSync(resolveSafeDest(existing.path), { force: true })
        }
      }
    }

    return { commitId: commit.commitId, restoredPaths }
  }

  async push(options?: {
    readonly remote?: string | undefined
    readonly branch?: string | undefined
  }): Promise<VaultRemoteSyncOutcome> {
    const remoteCfg = this.resolveRemoteConfig(options?.remote)
    const branch = options?.branch ?? (await this.getActiveBranch())
    const refName = branchRefName(branch)
    const localRef = await this.store.getRef(refName)
    if (!localRef) {
      throw new Error(`Cannot push: local branch '${branch}' has no commits.`)
    }

    const { transport, dispose } = this.createTransport(remoteCfg)
    try {
      const remoteRef = await transport.getRef(refName)
      const remoteTip = remoteRef?.commitId ?? null
      const localTip = localRef.commitId

      if (remoteTip === localTip) {
        await this.store.updateRefCas({
          name: remoteTrackingRefName(remoteCfg.name, branch),
          kind: 'remote-tracking',
          commitId: localTip,
          expectedCommitId:
            (await this.store.getRef(remoteTrackingRefName(remoteCfg.name, branch)))?.commitId ??
            null,
        })
        return {
          remote: remoteCfg.name,
          action: 'push',
          status: 'up-to-date',
          localCommitId: localTip,
          remoteCommitId: remoteTip,
          uploadedBlobs: 0,
          downloadedBlobs: 0,
          uploadedCommits: 0,
          downloadedCommits: 0,
        }
      }

      const localAncestors = await this.store.getAncestors(localTip)
      if (remoteTip !== null && !localAncestors.includes(remoteTip)) {
        return {
          remote: remoteCfg.name,
          action: 'push',
          status: 'conflict',
          localCommitId: localTip,
          remoteCommitId: remoteTip,
          uploadedBlobs: 0,
          downloadedBlobs: 0,
          uploadedCommits: 0,
          downloadedCommits: 0,
          detail: `CONFLICT_DIVERGED_REF: remote '${remoteCfg.name}' branch '${branch}' is at ${remoteTip}, which is not an ancestor of local ${localTip}.`,
        }
      }

      const remoteKnown = new Set<Blake3Seal>(
        remoteTip !== null ? await transport.getAncestors(remoteTip) : [],
      )
      const missingById = new Map<Blake3Seal, VaultCommitRecord>()
      for (const cid of localAncestors) {
        if (remoteKnown.has(cid)) continue
        const existingRemote = await transport.getCommit(cid)
        if (existingRemote) {
          remoteKnown.add(cid)
          continue
        }
        const c = await this.store.getCommit(cid)
        if (c) missingById.set(cid, c)
      }

      // Emit missing commits in strict parent-before-child topological order
      // so multi-parent / promoted merge commits never leave broken side-branch parents.
      const commitsToPush: VaultCommitRecord[] = []
      const emitted = new Set<Blake3Seal>()
      const visiting = new Set<Blake3Seal>()
      const emitTopo = (cid: Blake3Seal): void => {
        if (emitted.has(cid) || visiting.has(cid)) return
        const rec = missingById.get(cid)
        if (!rec) return
        visiting.add(cid)
        for (const parent of rec.parents) {
          if (missingById.has(parent)) {
            emitTopo(parent)
          }
        }
        visiting.delete(cid)
        emitted.add(cid)
        commitsToPush.push(rec)
      }
      for (const cid of missingById.keys()) {
        emitTopo(cid)
      }

      const digestSet = new Set<Blake3Seal>()
      for (const c of commitsToPush) {
        for (const f of c.files) digestSet.add(f.digest)
        if (c.irDigest) digestSet.add(c.irDigest)
      }

      const missingDigests = await transport.findMissingBlobs(Array.from(digestSet))
      for (const digest of missingDigests) {
        const bytes = await this.store.getBlob(digest)
        if (!bytes) {
          throw new Error(`Local CAS blob '${digest}' missing during push.`)
        }
        await transport.putBlob(digest, bytes)
      }

      for (const c of commitsToPush) {
        await transport.putCommit(c)
      }

      const cas = await transport.updateRefCas({
        name: refName,
        kind: 'branch',
        commitId: localTip,
        expectedCommitId: remoteTip,
      })

      if (!cas.ok) {
        return {
          remote: remoteCfg.name,
          action: 'push',
          status: 'conflict',
          localCommitId: localTip,
          remoteCommitId: cas.previousCommitId,
          uploadedBlobs: missingDigests.length,
          downloadedBlobs: 0,
          uploadedCommits: commitsToPush.length,
          downloadedCommits: 0,
          detail: `CONFLICT_DIVERGED_REF: CAS rejected update on '${refName}' (remote moved to ${cas.previousCommitId ?? '<none>'}).`,
        }
      }

      const trackingName = remoteTrackingRefName(remoteCfg.name, branch)
      const prevTracking = await this.store.getRef(trackingName)
      await this.store.updateRefCas({
        name: trackingName,
        kind: 'remote-tracking',
        commitId: localTip,
        expectedCommitId: prevTracking?.commitId ?? null,
      })

      return {
        remote: remoteCfg.name,
        action: 'push',
        status: 'synced',
        localCommitId: localTip,
        remoteCommitId: localTip,
        uploadedBlobs: missingDigests.length,
        downloadedBlobs: 0,
        uploadedCommits: commitsToPush.length,
        downloadedCommits: 0,
      }
    } finally {
      await dispose?.()
    }
  }

  private async downloadCommitClosure(
    transport: SpecVaultRemoteTransport,
    tipCommitId: Blake3Seal,
  ): Promise<{ readonly downloadedCommits: number; readonly downloadedBlobs: number }> {
    const ancestors = await transport.getAncestors(tipCommitId)
    const missingCommits: VaultCommitRecord[] = []
    for (const cid of ancestors) {
      if (await this.store.getCommit(cid)) continue
      const remoteCommit = await transport.getCommit(cid)
      if (!remoteCommit) {
        throw new Error(`Remote commit '${cid}' missing during fetch.`)
      }
      missingCommits.push(remoteCommit)
    }

    let downloadedBlobs = 0
    for (const c of missingCommits) {
      const neededDigests = new Set<Blake3Seal>()
      for (const f of c.files) neededDigests.add(f.digest)
      if (c.irDigest) neededDigests.add(c.irDigest)

      for (const digest of neededDigests) {
        if (await this.store.hasBlob(digest)) continue
        const bytes = await transport.getBlob(digest)
        if (!bytes) {
          throw new Error(`Remote CAS blob '${digest}' missing during fetch.`)
        }
        await this.store.putBlob(bytes, digest)
        downloadedBlobs += 1
      }
    }

    missingCommits.reverse()
    for (const c of missingCommits) {
      await this.store.putCommit(c)
    }

    return {
      downloadedCommits: missingCommits.length,
      downloadedBlobs,
    }
  }

  async fetch(options?: {
    readonly remote?: string | undefined
    readonly branch?: string | undefined
  }): Promise<VaultRemoteSyncOutcome> {
    const remoteCfg = this.resolveRemoteConfig(options?.remote)
    const branch = options?.branch ?? (await this.getActiveBranch())
    const refName = branchRefName(branch)
    const localRef = await this.store.getRef(refName)

    const { transport, dispose } = this.createTransport(remoteCfg)
    try {
      const remoteRef = await transport.getRef(refName)
      if (!remoteRef) {
        return {
          remote: remoteCfg.name,
          action: 'fetch',
          status: 'up-to-date',
          localCommitId: localRef?.commitId ?? null,
          remoteCommitId: null,
          uploadedBlobs: 0,
          downloadedBlobs: 0,
          uploadedCommits: 0,
          downloadedCommits: 0,
        }
      }

      const counts = await this.downloadCommitClosure(transport, remoteRef.commitId)
      const trackingName = remoteTrackingRefName(remoteCfg.name, branch)
      const prevTracking = await this.store.getRef(trackingName)
      await this.store.updateRefCas({
        name: trackingName,
        kind: 'remote-tracking',
        commitId: remoteRef.commitId,
        expectedCommitId: prevTracking?.commitId ?? null,
      })

      return {
        remote: remoteCfg.name,
        action: 'fetch',
        status: counts.downloadedCommits > 0 ? 'synced' : 'up-to-date',
        localCommitId: localRef?.commitId ?? null,
        remoteCommitId: remoteRef.commitId,
        uploadedBlobs: 0,
        downloadedBlobs: counts.downloadedBlobs,
        uploadedCommits: 0,
        downloadedCommits: counts.downloadedCommits,
      }
    } finally {
      await dispose?.()
    }
  }

  async pull(options?: {
    readonly remote?: string | undefined
    readonly branch?: string | undefined
    readonly restoreFiles?: boolean | undefined
  }): Promise<VaultRemoteSyncOutcome> {
    const remoteCfg = this.resolveRemoteConfig(options?.remote)
    const branch = options?.branch ?? (await this.getActiveBranch())
    const refName = branchRefName(branch)
    const fetchOutcome = await this.fetch({ remote: remoteCfg.name, branch })
    const remoteTip = fetchOutcome.remoteCommitId
    const localRef = await this.store.getRef(refName)
    const localTip = localRef?.commitId ?? null

    if (!remoteTip || localTip === remoteTip) {
      return { ...fetchOutcome, action: 'pull', status: 'up-to-date' }
    }

    const remoteAncestors = await this.store.getAncestors(remoteTip)
    if (localTip === null || remoteAncestors.includes(localTip)) {
      const cas = await this.store.updateRefCas({
        name: refName,
        kind: 'branch',
        commitId: remoteTip,
        expectedCommitId: localTip,
      })
      if (!cas.ok) {
        return {
          ...fetchOutcome,
          action: 'pull',
          status: 'conflict',
          detail: `CONFLICT_DIVERGED_REF: local branch '${branch}' moved concurrently.`,
        }
      }
      if (options?.restoreFiles !== false) {
        await this.restoreSnapshot({ commitId: remoteTip, cleanExtraFiles: true })
      }
      return {
        ...fetchOutcome,
        action: 'pull',
        status: 'fast-forwarded',
        localCommitId: remoteTip,
        remoteCommitId: remoteTip,
      }
    }

    const localAncestors = await this.store.getAncestors(localTip)
    if (localAncestors.includes(remoteTip)) {
      return { ...fetchOutcome, action: 'pull', status: 'up-to-date' }
    }

    return {
      ...fetchOutcome,
      action: 'pull',
      status: 'conflict',
      detail: `CONFLICT_DIVERGED_REF: local ${localTip} and remote ${remoteTip} have diverged on branch '${branch}'.`,
    }
  }

  async sync(options?: {
    readonly remote?: string | undefined
    readonly branch?: string | undefined
    readonly restoreFiles?: boolean | undefined
  }): Promise<VaultRemoteSyncOutcome> {
    const remoteCfg = this.resolveRemoteConfig(options?.remote)
    const branch = options?.branch ?? (await this.getActiveBranch())
    const fetchOutcome = await this.fetch({ remote: remoteCfg.name, branch })
    const localRef = await this.store.getRef(branchRefName(branch))
    const localTip = localRef?.commitId ?? null
    const remoteTip = fetchOutcome.remoteCommitId

    if (!localTip && !remoteTip) {
      return { ...fetchOutcome, action: 'sync', status: 'up-to-date' }
    }
    if (localTip === remoteTip) {
      return { ...fetchOutcome, action: 'sync', status: 'up-to-date' }
    }
    if (!localTip && remoteTip) {
      const pulled = await this.pull({
        remote: remoteCfg.name,
        branch,
        restoreFiles: options?.restoreFiles,
      })
      return { ...pulled, action: 'sync' }
    }
    if (localTip && !remoteTip) {
      const pushed = await this.push({ remote: remoteCfg.name, branch })
      return { ...pushed, action: 'sync' }
    }

    const remoteAncestors = await this.store.getAncestors(remoteTip!)
    if (remoteAncestors.includes(localTip!)) {
      const pulled = await this.pull({
        remote: remoteCfg.name,
        branch,
        restoreFiles: options?.restoreFiles,
      })
      return { ...pulled, action: 'sync' }
    }

    const localAncestors = await this.store.getAncestors(localTip!)
    if (localAncestors.includes(remoteTip!)) {
      const pushed = await this.push({ remote: remoteCfg.name, branch })
      return { ...pushed, action: 'sync' }
    }

    return {
      ...fetchOutcome,
      action: 'sync',
      status: 'conflict',
      detail: `CONFLICT_DIVERGED_REF: local ${localTip} and remote ${remoteTip} have diverged on branch '${branch}'.`,
    }
  }

  async verifyIntegrity(): Promise<VaultIntegrityReport> {
    const issues: VaultIntegrityIssue[] = []
    const refs = await this.store.listRefs()
    const commits = await this.store.listCommits({ limit: 100_000 })
    const commitMap = new Map(commits.map((c) => [c.commitId, c]))

    for (const ref of refs) {
      if (!commitMap.has(ref.commitId)) {
        issues.push({
          code: 'ORPHAN_REF',
          target: ref.name,
          detail: `Ref '${ref.name}' points to missing commit ${ref.commitId}.`,
        })
      }
    }

    const checkedBlobs = new Set<Blake3Seal>()
    for (const commit of commits) {
      for (const parent of commit.parents) {
        if (!commitMap.has(parent)) {
          issues.push({
            code: 'BROKEN_PARENT',
            target: commit.commitId,
            detail: `Commit ${commit.commitId} references missing parent ${parent}.`,
          })
        }
      }
      if (commit.irDigest) {
        const irBytes = await this.store.getBlob(commit.irDigest)
        if (!irBytes) {
          issues.push({
            code: 'MISSING_IR_BLOB',
            target: commit.irDigest,
            detail: `Commit ${commit.commitId} missing IR snapshot blob ${commit.irDigest}.`,
          })
        } else {
          checkedBlobs.add(commit.irDigest)
          const actual = formatBlake3Seal(blake3Unkeyed(irBytes))
          if (actual !== commit.irDigest) {
            issues.push({
              code: 'BLOB_HASH_MISMATCH',
              target: commit.irDigest,
              detail: `IR blob hash mismatch: expected ${commit.irDigest}, got ${actual}.`,
            })
          }
        }
      }
      const expectedTreeDigest = computeVaultTreeDigest(commit.files)
      if (expectedTreeDigest !== commit.treeDigest) {
        issues.push({
          code: 'TREE_DIGEST_MISMATCH',
          target: commit.commitId,
          detail: `Commit ${commit.commitId} treeDigest mismatch: expected ${commit.treeDigest}, computed ${expectedTreeDigest}.`,
        })
      }
      const expectedCommitId = computeVaultCommitId({
        format: commit.format,
        branch: commit.branch,
        parents: commit.parents,
        message: commit.message,
        createdAt: commit.createdAt,
        treeDigest: commit.treeDigest,
        irDigest: commit.irDigest ?? null,
        provenance: commit.provenance,
        tags: commit.tags,
      })
      if (expectedCommitId !== commit.commitId) {
        issues.push({
          code: 'COMMIT_ID_MISMATCH',
          target: commit.commitId,
          detail: `Commit ${commit.commitId} header seal mismatch: computed ${expectedCommitId}.`,
        })
      }
      for (const file of commit.files) {
        try {
          assertSafeVaultRelPath(file.path)
        } catch (err) {
          issues.push({
            code: 'UNSAFE_FILE_PATH',
            target: `${commit.commitId}:${file.path}`,
            detail: err instanceof Error ? err.message : String(err),
          })
          continue
        }
        const bytes = await this.store.getBlob(file.digest)
        if (!bytes) {
          issues.push({
            code: 'MISSING_BLOB',
            target: file.digest,
            detail: `File '${file.path}' in ${commit.commitId} missing CAS blob ${file.digest}.`,
          })
          continue
        }
        checkedBlobs.add(file.digest)
        const actual = formatBlake3Seal(blake3Unkeyed(bytes))
        if (actual !== file.digest) {
          issues.push({
            code: 'BLOB_HASH_MISMATCH',
            target: file.digest,
            detail: `File '${file.path}' CAS digest mismatch: expected ${file.digest}, got ${actual}.`,
          })
        } else if (file.docSeal) {
          const text = Utf8TextZodSchema.parse(TEXT_DECODER.decode(bytes))
          const sealed = sealMarkdownWithSpans(text)
          if (sealed.docSeal !== file.docSeal) {
            issues.push({
              code: 'SECTION_SEAL_MISMATCH',
              target: `${commit.commitId}:${file.path}`,
              detail: `Markdown section doc_seal mismatch: expected ${file.docSeal}, got ${sealed.docSeal}.`,
            })
          }
        }
      }
    }

    return {
      ok: issues.length === 0,
      checkedCommits: commits.length,
      checkedBlobs: checkedBlobs.size,
      checkedRefs: refs.length,
      issues,
    }
  }

  async gc(options?: { readonly dryRun?: boolean | undefined }): Promise<VaultGcReport> {
    const dryRun = options?.dryRun ?? true
    const refs = await this.store.listRefs()
    const reachableCommits = new Set<Blake3Seal>()
    const liveBlobs = new Set<Blake3Seal>()

    for (const ref of refs) {
      const ancestors = await this.store.getAncestors(ref.commitId)
      for (const cid of ancestors) {
        if (reachableCommits.has(cid)) continue
        reachableCommits.add(cid)
        const c = await this.store.getCommit(cid)
        if (!c) continue
        if (c.irDigest) liveBlobs.add(c.irDigest)
        for (const f of c.files) {
          liveBlobs.add(f.digest)
        }
      }
    }

    if (!dryRun && this.store.deleteCommits) {
      const allCommits = await this.store.listCommits({ limit: 100_000 })
      const unreachableCommitIds = allCommits
        .filter((c) => !reachableCommits.has(c.commitId))
        .map((c) => c.commitId)
      if (unreachableCommitIds.length > 0) {
        await this.store.deleteCommits(unreachableCommitIds)
      }
    }

    const allBlobs = await this.store.listBlobDigests()
    const prunedDigests: Blake3Seal[] = []
    let reclaimedBytes = 0

    for (const digest of allBlobs) {
      if (liveBlobs.has(digest)) continue
      const size = (await this.store.statBlobSize(digest)) ?? 0
      reclaimedBytes += size
      prunedDigests.push(digest)
      if (!dryRun) {
        await this.store.deleteBlob(digest)
      }
    }

    return {
      dryRun,
      keptCommits: reachableCommits.size,
      keptBlobs: liveBlobs.size,
      prunedBlobs: prunedDigests.length,
      reclaimedBytes,
      prunedDigests,
    }
  }
}

export async function initSpecVault(
  options: InitSpecVaultOptions,
): Promise<SpecVaultManager> {
  const workspaceDir = path.resolve(options.workspaceDir)
  const vaultDir = path.resolve(options.vaultDir ?? path.join(workspaceDir, '.spec-vault'))
  const configPath = path.join(vaultDir, 'config.json')
  mkdirSync(vaultDir, { recursive: true })

  let config: VaultConfig
  if (existsSync(configPath) && !options.force) {
    config = VaultConfigZodSchema.parse(
      JSON.parse(readFileSync(configPath, 'utf8')),
    ) as VaultConfig
  } else {
    config = {
      format: SPEC_VAULT_CONFIG_FORMAT,
      vaultId: `vault_${randomUUID()}`,
      defaultBranch: options.defaultBranch ?? 'main',
      createdAt: new Date().toISOString(),
      workspaceRootHint: workspaceDir,
      remotes: [],
    }
    writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8')
  }

  const store = new LocalSpecVaultStore(vaultDir)
  const existingBranch = await store.getMeta('activeBranch')
  if (!existingBranch) {
    await store.setMeta('activeBranch', config.defaultBranch)
  }

  return new SpecVaultManager({
    workspaceDir,
    vaultDir,
    configPath,
    store,
    config,
  })
}

export async function openSpecVault(
  options: OpenSpecVaultOptions,
): Promise<SpecVaultManager> {
  const workspaceDir = path.resolve(options.workspaceDir)
  const vaultDir = path.resolve(options.vaultDir ?? path.join(workspaceDir, '.spec-vault'))
  const configPath = path.join(vaultDir, 'config.json')
  if (!existsSync(configPath) || !statSync(vaultDir).isDirectory()) {
    throw new Error(
      `Spec Vault not initialized at '${vaultDir}'. Run 'oa-authoring vault init' first.`,
    )
  }
  const config = VaultConfigZodSchema.parse(
    JSON.parse(readFileSync(configPath, 'utf8')),
  ) as VaultConfig
  const store = new LocalSpecVaultStore(vaultDir)
  return new SpecVaultManager({
    workspaceDir,
    vaultDir,
    configPath,
    store,
    config,
    remoteTransports: options.remoteTransports,
  })
}
