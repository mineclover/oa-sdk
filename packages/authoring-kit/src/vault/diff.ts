import type {
  AuthoringSpecIr,
  IrFieldNode,
  IrModelNode,
  IrProseSlotNode,
  IrRecipeNode,
} from '../compiler/ir.js'
import { compareAsciiPaths, diffVaultFileSections } from '../scanner-core.js'
import type {
  Blake3Seal,
  VaultCommitDiffReport,
  VaultCommitRecord,
  VaultFileDiffItem,
  VaultIrChangeItem,
  VaultIrDiffReport,
} from './types.js'

function diffFields(
  ownerLabel: string,
  baseFields: readonly IrFieldNode[],
  nextFields: readonly IrFieldNode[],
  changes: VaultIrChangeItem[],
): void {
  const baseByName = new Map(baseFields.map((f) => [f.name, f]))
  const nextByName = new Map(nextFields.map((f) => [f.name, f]))

  for (const [name, baseField] of baseByName) {
    const nextField = nextByName.get(name)
    const target = `${ownerLabel}.${name}`
    if (!nextField) {
      changes.push({
        code: 'FIELD_REMOVED',
        severity: 'breaking',
        target,
        detail: `Field '${name}' was removed from ${ownerLabel}.`,
      })
      continue
    }

    if (!baseField.required && nextField.required) {
      changes.push({
        code: 'FIELD_MADE_REQUIRED',
        severity: 'breaking',
        target,
        detail: `Optional field '${target}' became required.`,
      })
    } else if (baseField.required && !nextField.required) {
      changes.push({
        code: 'FIELD_MADE_OPTIONAL',
        severity: 'non-breaking',
        target,
        detail: `Required field '${target}' became optional.`,
      })
    }

    if (baseField.valueType !== nextField.valueType) {
      changes.push({
        code: 'FIELD_TYPE_CHANGED',
        severity: 'breaking',
        target,
        detail: `Field '${target}' type changed from '${baseField.valueType}' to '${nextField.valueType}'.`,
      })
    }

    const baseRole = baseField.semantic?.role ?? 'none'
    const nextRole = nextField.semantic?.role ?? 'none'
    if (baseRole !== nextRole) {
      changes.push({
        code: 'ROLE_CHANGED',
        severity: 'breaking',
        target,
        detail: `Field '${target}' semantic role changed from '${baseRole}' to '${nextRole}'.`,
      })
    }

    if (baseField.pattern !== nextField.pattern) {
      changes.push({
        code: 'PATTERN_CHANGED',
        severity: 'breaking',
        target,
        detail: `Field '${target}' regex pattern changed from '${baseField.pattern ?? '<none>'}' to '${nextField.pattern ?? '<none>'}'.`,
      })
    }

    const baseEnum = new Set(baseField.enumValues ?? [])
    const nextEnum = new Set(nextField.enumValues ?? [])
    for (const val of baseEnum) {
      if (!nextEnum.has(val)) {
        changes.push({
          code: 'ENUM_VALUE_REMOVED',
          severity: 'breaking',
          target,
          detail: `Enum value '${val}' was removed from '${target}'.`,
        })
      }
    }
    for (const val of nextEnum) {
      if (!baseEnum.has(val)) {
        changes.push({
          code: 'ENUM_VALUE_ADDED',
          severity: 'additive',
          target,
          detail: `Enum value '${val}' was added to '${target}'.`,
        })
      }
    }

    const baseTargets = new Set(baseField.semantic?.refTarget?.targetSchemas ?? [])
    const nextTargets = new Set(nextField.semantic?.refTarget?.targetSchemas ?? [])
    for (const schemaId of baseTargets) {
      if (!nextTargets.has(schemaId)) {
        changes.push({
          code: 'REF_TARGET_REMOVED',
          severity: 'breaking',
          target,
          detail: `Reference target '${schemaId}' was removed from '${target}'.`,
        })
      }
    }
    for (const schemaId of nextTargets) {
      if (!baseTargets.has(schemaId)) {
        changes.push({
          code: 'REF_TARGET_ADDED',
          severity: 'additive',
          target,
          detail: `Reference target '${schemaId}' was added to '${target}'.`,
        })
      }
    }
  }

  for (const [name, nextField] of nextByName) {
    if (baseByName.has(name)) continue
    const target = `${ownerLabel}.${name}`
    if (nextField.required) {
      changes.push({
        code: 'REQUIRED_FIELD_ADDED',
        severity: 'breaking',
        target,
        detail: `New required field '${target}' (${nextField.valueType}) was added.`,
      })
    } else {
      changes.push({
        code: 'FIELD_ADDED',
        severity: 'additive',
        target,
        detail: `New optional field '${target}' (${nextField.valueType}) was added.`,
      })
    }
  }
}

function diffProseSlots(
  recipeId: string,
  baseSlots: readonly IrProseSlotNode[],
  nextSlots: readonly IrProseSlotNode[],
  changes: VaultIrChangeItem[],
): void {
  const baseById = new Map(baseSlots.map((s) => [s.id, s]))
  const nextById = new Map(nextSlots.map((s) => [s.id, s]))

  for (const [slotId, baseSlot] of baseById) {
    const nextSlot = nextById.get(slotId)
    const target = `recipe:${recipeId}#${slotId}`
    if (!nextSlot) {
      changes.push({
        code: 'PROSE_SLOT_REMOVED',
        severity: 'breaking',
        target,
        detail: `Prose slot '${slotId}' was removed from recipe '${recipeId}'.`,
      })
      continue
    }
    if (!baseSlot.required && nextSlot.required) {
      changes.push({
        code: 'PROSE_SLOT_MADE_REQUIRED',
        severity: 'breaking',
        target,
        detail: `Prose slot '${slotId}' in recipe '${recipeId}' became required.`,
      })
    } else if (baseSlot.required && !nextSlot.required) {
      changes.push({
        code: 'PROSE_SLOT_MADE_OPTIONAL',
        severity: 'non-breaking',
        target,
        detail: `Prose slot '${slotId}' in recipe '${recipeId}' became optional.`,
      })
    }
  }

  for (const [slotId] of nextById) {
    if (!baseById.has(slotId)) {
      changes.push({
        code: 'PROSE_SLOT_ADDED',
        severity: 'additive',
        target: `recipe:${recipeId}#${slotId}`,
        detail: `Prose slot '${slotId}' was added to recipe '${recipeId}'.`,
      })
    }
  }
}

/**
 * Computes semantic TypeSpec IR differences between two compiled snapshots,
 * classifying every change into `breaking`, `additive`, or `non-breaking`.
 */
export function diffAuthoringSpecIr(
  baseIr: AuthoringSpecIr | null,
  nextIr: AuthoringSpecIr | null,
): VaultIrDiffReport {
  const baseIrHash: Blake3Seal | null = baseIr?.irDigest ?? null
  const nextIrHash: Blake3Seal | null = nextIr?.irDigest ?? null

  if (!baseIr && !nextIr) {
    return {
      baseIrHash: null,
      nextIrHash: null,
      hasChanges: false,
      breakingCount: 0,
      additiveCount: 0,
      nonBreakingCount: 0,
      recommendedBump: 'none',
      changes: [],
    }
  }

  const changes: VaultIrChangeItem[] = []
  const baseModels: readonly IrModelNode[] = baseIr?.models ?? []
  const nextModels: readonly IrModelNode[] = nextIr?.models ?? []
  const baseRecipes: readonly IrRecipeNode[] = baseIr?.recipes ?? []
  const nextRecipes: readonly IrRecipeNode[] = nextIr?.recipes ?? []

  const baseModelsByName = new Map(baseModels.map((m) => [m.name, m]))
  const nextModelsByName = new Map(nextModels.map((m) => [m.name, m]))

  for (const [name, baseModel] of baseModelsByName) {
    const nextModel = nextModelsByName.get(name)
    if (!nextModel) {
      changes.push({
        code: 'MODEL_REMOVED',
        severity: 'breaking',
        target: `model:${name}`,
        detail: `Model '${name}' was removed.`,
      })
      continue
    }
    diffFields(`model:${name}`, baseModel.fields, nextModel.fields, changes)
  }

  for (const [name] of nextModelsByName) {
    if (!baseModelsByName.has(name)) {
      changes.push({
        code: 'MODEL_ADDED',
        severity: 'additive',
        target: `model:${name}`,
        detail: `Model '${name}' was added.`,
      })
    }
  }

  const baseRecipesById = new Map(baseRecipes.map((r) => [r.id, r]))
  const nextRecipesById = new Map(nextRecipes.map((r) => [r.id, r]))

  for (const [id, baseRecipe] of baseRecipesById) {
    const nextRecipe = nextRecipesById.get(id)
    if (!nextRecipe) {
      changes.push({
        code: 'RECIPE_REMOVED',
        severity: 'breaking',
        target: `recipe:${id}`,
        detail: `Recipe '${id}' was removed.`,
      })
      continue
    }
    if (baseRecipe.graphRole !== nextRecipe.graphRole) {
      changes.push({
        code: 'ROLE_CHANGED',
        severity: 'breaking',
        target: `recipe:${id}`,
        detail: `Recipe '${id}' graphRole changed from '${baseRecipe.graphRole}' to '${nextRecipe.graphRole}'.`,
      })
    }
    diffFields(
      `recipe:${id}.frontmatter`,
      baseRecipe.frontmatterFields,
      nextRecipe.frontmatterFields,
      changes,
    )
    diffFields(
      `recipe:${id}.sections`,
      baseRecipe.sectionFields,
      nextRecipe.sectionFields,
      changes,
    )
    diffProseSlots(id, baseRecipe.proseSlots, nextRecipe.proseSlots, changes)
  }

  for (const [id] of nextRecipesById) {
    if (!baseRecipesById.has(id)) {
      changes.push({
        code: 'RECIPE_ADDED',
        severity: 'additive',
        target: `recipe:${id}`,
        detail: `Recipe '${id}' was added.`,
      })
    }
  }

  const breakingCount = changes.filter((c) => c.severity === 'breaking').length
  const additiveCount = changes.filter((c) => c.severity === 'additive').length
  const nonBreakingCount = changes.filter((c) => c.severity === 'non-breaking').length
  const hasChanges = changes.length > 0 || baseIrHash !== nextIrHash

  const recommendedBump: VaultIrDiffReport['recommendedBump'] =
    breakingCount > 0
      ? 'major'
      : additiveCount > 0
        ? 'minor'
        : nonBreakingCount > 0 || hasChanges
          ? 'patch'
          : 'none'

  return {
    baseIrHash,
    nextIrHash,
    hasChanges,
    breakingCount,
    additiveCount,
    nonBreakingCount,
    recommendedBump,
    changes,
  }
}

/**
 * Combines BLAKE3 file digest diffs, RapidHash V3 Markdown section diffs,
 * and optional TypeSpec IR semantic diffs between two Vault commits.
 */
export function diffVaultCommits(params: {
  readonly baseRef: string
  readonly targetRef: string
  readonly baseCommit: VaultCommitRecord | null
  readonly targetCommit: VaultCommitRecord
  readonly baseIr?: AuthoringSpecIr | null | undefined
  readonly targetIr?: AuthoringSpecIr | null | undefined
}): VaultCommitDiffReport {
  const baseFiles = params.baseCommit?.files ?? []
  const nextFiles = params.targetCommit.files
  const baseByPath = new Map(baseFiles.map((f) => [f.path, f]))
  const nextByPath = new Map(nextFiles.map((f) => [f.path, f]))
  const fileDiffs: VaultFileDiffItem[] = []

  for (const [filePath, baseFile] of baseByPath) {
    const nextFile = nextByPath.get(filePath)
    if (!nextFile) {
      const sectionDiffs = diffVaultFileSections(baseFile, undefined)
      fileDiffs.push({
        path: filePath,
        status: 'removed',
        baseDigest: baseFile.digest,
        ...(sectionDiffs ? { sectionDiffs } : {}),
      })
      continue
    }
    if (baseFile.digest !== nextFile.digest) {
      const sectionDiffs = diffVaultFileSections(baseFile, nextFile)
      fileDiffs.push({
        path: filePath,
        status: 'modified',
        baseDigest: baseFile.digest,
        nextDigest: nextFile.digest,
        ...(sectionDiffs ? { sectionDiffs } : {}),
      })
    }
  }

  for (const [filePath, nextFile] of nextByPath) {
    if (!baseByPath.has(filePath)) {
      const sectionDiffs = diffVaultFileSections(undefined, nextFile)
      fileDiffs.push({
        path: filePath,
        status: 'added',
        nextDigest: nextFile.digest,
        ...(sectionDiffs ? { sectionDiffs } : {}),
      })
    }
  }

  fileDiffs.sort((a, b) => compareAsciiPaths(a.path, b.path))

  const irDiff =
    params.baseIr !== undefined || params.targetIr !== undefined
      ? diffAuthoringSpecIr(params.baseIr ?? null, params.targetIr ?? null)
      : null

  return {
    baseRef: params.baseRef,
    targetRef: params.targetRef,
    baseCommitId: params.baseCommit?.commitId ?? null,
    targetCommitId: params.targetCommit.commitId,
    fileDiffs,
    irDiff,
  }
}
