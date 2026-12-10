/**
 * Slot-Filling Proposal Application & Isolated Workspace Staging/Commit Helpers.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { stageIsolatedWorkspace } from '../../spec-ops/authoring-bench.js'
import {
  defaultMetaPlatformAdapter,
  type MetaPlatformAdapter,
  type MetaWorkspaceScope,
} from './meta-platform-adapter.js'
import { type EntitySlotSnapshot } from './open-slot-scanner.js'
import {
  type ProcedureBlueprint,
  type SlotFillPatchProposal,
  type SlotScalarOrStringArray,
} from './procedure-blueprint.js'
import { DEFAULT_SPEC_OPS_DIR } from './recipe-studio.js'

export class AxisAOwnershipError extends Error {
  constructor(
    public readonly entityId: string,
    public readonly fieldPath: string,
    message?: string,
  ) {
    super(
      message ??
        `Axis A ownership violation for '${entityId}': section field '${fieldPath}' is owned by collectHeadings (to: '${fieldPath}') and must be filled via proseUpdates / meta prose.`,
    )
    this.name = 'AxisAOwnershipError'
  }
}

export interface ApplySlotFillResult {
  readonly ok: boolean
  readonly entityId: string
  readonly dryRun: boolean
  readonly appliedSetCount: number
  readonly appliedProseCount: number
  readonly touchedFiles: readonly string[]
  readonly errors: readonly string[]
}

function serializeCliScalarOrArray(value: SlotScalarOrStringArray): string {
  if (Array.isArray(value)) {
    return JSON.stringify(value)
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return String(value)
  }
  return value
}

export function extractTouchedFilesFromEnvelope(data: unknown): string[] {
  if (!data || typeof data !== 'object') return []
  const record = data as Record<string, unknown>
  const files = new Set<string>()
  const arrays = [record.results, record.patches, record.items, record.changes]
  for (const maybeArr of arrays) {
    if (!Array.isArray(maybeArr)) continue
    for (const entry of maybeArr) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as { filePath?: unknown }).filePath === 'string'
      ) {
        files.add((entry as { filePath: string }).filePath)
      }
    }
  }
  if (Array.isArray(record.changedFiles)) {
    for (const f of record.changedFiles) {
      if (typeof f === 'string') files.add(f)
    }
  }
  return Array.from(files)
}

/**
 * Applies a single entity's `SlotFillPatchProposal` non-destructively via
 * `MetaPlatformAdapter` (`set` + `prose`), enforcing Axis A ownership.
 */
export function applySlotFillProposal(params: {
  readonly workspaceDir: string
  readonly blueprint?: ProcedureBlueprint
  readonly proposal: SlotFillPatchProposal
  readonly dryRun?: boolean
  readonly entitySnapshot?: EntitySlotSnapshot
  readonly headingOwnedPaths?: readonly string[]
  readonly adapter?: MetaPlatformAdapter
}): ApplySlotFillResult {
  const { workspaceDir, blueprint, proposal } = params
  const adapter = params.adapter ?? defaultMetaPlatformAdapter
  const dryRun = params.dryRun === true

  const docsSubdir = blueprint?.platform.docsSubdir ?? 'docs'
  const schemasRelPath = blueprint?.platform.schemasRelPath ?? 'schemas'
  const profileRelPath = blueprint?.platform.profileRelPath ?? 'config/profile.json'
  const scope: MetaWorkspaceScope = {
    workspaceDir,
    docsSubdir,
    schemasRelPath,
    profileRelPath,
  }

  const headingOwned = new Set<string>(
    params.headingOwnedPaths ?? params.entitySnapshot?.headingOwnedPaths ?? [],
  )

  for (const patch of proposal.sectionSets) {
    if (headingOwned.has(patch.path)) {
      throw new AxisAOwnershipError(proposal.entityId, patch.path)
    }
  }

  const touchedFiles = new Set<string>()
  if (params.entitySnapshot?.filePath && !dryRun) {
    touchedFiles.add(
      params.entitySnapshot.filePath.startsWith(`${docsSubdir}/`)
        ? params.entitySnapshot.filePath
        : `${docsSubdir}/${params.entitySnapshot.filePath}`,
    )
  }

  const errors: string[] = []
  let appliedSetCount = 0
  let appliedProseCount = 0

  const combinedSets = [...proposal.frontmatterSets, ...proposal.sectionSets]
  if (combinedSets.length > 0) {
    const res = adapter.set({
      scope,
      entityId: proposal.entityId,
      sets: combinedSets.map((item) => `${item.path}=${serializeCliScalarOrArray(item.value)}`),
      createMissingKey: true,
      dryRun,
      noVerify: true,
      noRecord: true,
    })
    if (!res.ok) {
      errors.push(
        `meta set failed for '${proposal.entityId}': ${res.errorMessage ?? res.stderr}`,
      )
    } else {
      appliedSetCount = combinedSets.length
      for (const file of extractTouchedFilesFromEnvelope(res.data)) {
        const clean = file.startsWith(`${docsSubdir}/`) ? file : `${docsSubdir}/${file}`
        touchedFiles.add(clean)
      }
    }
  }

  for (const prose of proposal.proseUpdates) {
    const res = adapter.prose({
      scope,
      entityId: proposal.entityId,
      headingOrSlotId: prose.headingOrSlotId,
      content: prose.content,
      mode: prose.mode,
      createMissingHeading: true,
      dryRun,
      noVerify: true,
      noRecord: true,
    })
    if (!res.ok) {
      errors.push(
        `meta prose (${prose.headingOrSlotId}) failed for '${proposal.entityId}': ${res.errorMessage ?? res.stderr}`,
      )
    } else {
      appliedProseCount += 1
      for (const file of extractTouchedFilesFromEnvelope(res.data)) {
        const clean = file.startsWith(`${docsSubdir}/`) ? file : `${docsSubdir}/${file}`
        touchedFiles.add(clean)
      }
    }
  }

  return {
    ok: errors.length === 0,
    entityId: proposal.entityId,
    dryRun,
    appliedSetCount,
    appliedProseCount,
    touchedFiles: Array.from(touchedFiles).sort(),
    errors,
  }
}

export function stageWorkspaceCopy(
  workspace: string,
  targetWorkspaceDir: string,
): { readonly tempRoot: string; readonly stagedDir: string } {
  if (workspace === 'spec-ops' && resolve(targetWorkspaceDir) === resolve(DEFAULT_SPEC_OPS_DIR)) {
    const staged = stageIsolatedWorkspace()
    return { tempRoot: staged.tempRoot, stagedDir: staged.stagedSpecOpsDir }
  }
  const tempRoot = mkdtempSync(join(tmpdir(), 'md-meta-proc-'))
  const stagedDir = join(tempRoot, basename(targetWorkspaceDir) || 'workspace')
  cpSync(targetWorkspaceDir, stagedDir, {
    recursive: true,
    filter: (src) => {
      const name = basename(src)
      return name !== '.env' && !name.startsWith('.env.') && name !== '.change-manager'
    },
  })
  return { tempRoot, stagedDir }
}

export function copySafeProcedureArtifactsToTarget(
  stagedDir: string,
  targetDir: string,
  relPaths: readonly string[],
): string[] {
  const realTargetRoot = resolve(targetDir)
  const copied: string[] = []
  for (const rel of relPaths) {
    const cleanRel = rel.replace(/\\/g, '/').replace(/^\/+/, '')
    if (
      !cleanRel.startsWith('docs/') &&
      !cleanRel.startsWith('config/') &&
      !cleanRel.startsWith('schemas/') &&
      !cleanRel.startsWith('blueprints/') &&
      !cleanRel.startsWith('prompts/')
    ) {
      throw new Error(`Refused committing unexpected path outside managed dirs: ${rel}`)
    }
    const srcAbs = join(stagedDir, cleanRel)
    if (!existsSync(srcAbs)) continue
    const destAbs = resolve(realTargetRoot, cleanRel)
    const relCheck = relative(realTargetRoot, destAbs)
    if (relCheck.startsWith('..') || relCheck === '') {
      throw new Error(`Target commit path traversal blocked: ${rel}`)
    }
    mkdirSync(dirname(destAbs), { recursive: true })
    writeFileSync(destAbs, readFileSync(srcAbs, 'utf8'), 'utf8')
    copied.push(cleanRel)
  }
  return copied
}
