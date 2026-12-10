/**
 * Stage 3 Semantic Analyzer: 9 fail-closed & warning rules evaluated over `AuthoringSpecIr`.
 */

import type { AuthoringSpecIr, CompilerDiagnostic } from './ir.js'

export interface IrValidationResult {
  readonly valid: boolean
  readonly errors: readonly CompilerDiagnostic[]
  readonly warnings: readonly CompilerDiagnostic[]
  readonly diagnostics: readonly CompilerDiagnostic[]
}

/**
 * Validates `AuthoringSpecIr` across pragma syntax, recipe IDs, prose slots,
 * frontmatter references, identity roles, section-ref targets, Axis A ownership shadowing,
 * regex patterns, and recipe reference cycles.
 */
export function validateAuthoringSpecIr(ir: AuthoringSpecIr): IrValidationResult {
  const diagnostics: CompilerDiagnostic[] = [...ir.parseDiagnostics]
  const modelMap = new Map(ir.models.map((m) => [m.name, m]))
  const recipeIds = new Set<string>()
  const duplicateSeen = new Set<string>()

  for (const recipe of ir.recipes) {
    if (recipeIds.has(recipe.id)) {
      if (!duplicateSeen.has(recipe.id)) {
        duplicateSeen.add(recipe.id)
        diagnostics.push({
          severity: 'error',
          code: 'TSP_IR_DUPLICATE_RECIPE_ID',
          recipeId: recipe.id,
          modelName: recipe.sectionModel,
          message: `Duplicate recipe id '${recipe.id}' declared in TypeSpec authoring spec.`,
        })
      }
    } else {
      recipeIds.add(recipe.id)
    }

    // Check frontmatterModel existence
    if (recipe.frontmatterModel && !modelMap.has(recipe.frontmatterModel)) {
      diagnostics.push({
        severity: 'error',
        code: 'TSP_IR_UNKNOWN_FRONTMATTER_MODEL',
        recipeId: recipe.id,
        modelName: recipe.sectionModel,
        message: `Recipe '${recipe.id}' references unknown frontmatterModel '${recipe.frontmatterModel}'.`,
      })
    }

    // Check duplicate prose slots & Axis A YAML shadowing
    const seenProseIds = new Set<string>()
    const yamlFieldNames = new Set(recipe.sectionFields.map((f) => f.name))

    for (const slot of recipe.proseSlots) {
      if (seenProseIds.has(slot.id)) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_IR_DUPLICATE_PROSE_SLOT',
          recipeId: recipe.id,
          modelName: recipe.sectionModel,
          fieldName: slot.id,
          message: `Duplicate prose slot '${slot.id}' in recipe '${recipe.id}'.`,
        })
      }
      seenProseIds.add(slot.id)

      if (yamlFieldNames.has(slot.id)) {
        diagnostics.push({
          severity: 'error',
          code: 'TSP_IR_AXIS_A_PROSE_SHADOW',
          recipeId: recipe.id,
          modelName: recipe.sectionModel,
          fieldName: slot.id,
          message: `Axis A violation in recipe '${recipe.id}' (${recipe.sectionModel}): property '${slot.id}' cannot exist in both YAML model and @md.prose slot.`,
        })
      }
    }

    // Check at least one identity field
    const hasIdentity = recipe.sectionFields.some((f) => f.semantic?.role === 'identity')
    if (!hasIdentity) {
      diagnostics.push({
        severity: 'error',
        code: 'TSP_IR_MISSING_IDENTITY_FIELD',
        recipeId: recipe.id,
        modelName: recipe.sectionModel,
        message: `Recipe '${recipe.id}' (${recipe.sectionModel}) must mark at least one field with 'role=identity'.`,
      })
    }
  }

  // Validate regex patterns across all models
  for (const model of ir.models) {
    for (const field of model.fields) {
      if (field.pattern) {
        try {
          // eslint-disable-next-line no-new
          new RegExp(field.pattern)
        } catch (err) {
          diagnostics.push({
            severity: 'error',
            code: 'TSP_IR_INVALID_PATTERN_REGEX',
            modelName: model.name,
            fieldName: field.name,
            ...(field.location?.filePath ? { filePath: field.location.filePath } : {}),
            ...(field.location?.line ? { line: field.location.line } : {}),
            message: `Invalid @pattern regex '${field.pattern}' on ${model.name}.${field.name}: ${err instanceof Error ? err.message : String(err)}`,
          })
        }
      }
    }
  }

  // Validate section-ref targetSchemas against known recipes
  if (recipeIds.size > 0) {
    for (const rel of ir.relations) {
      if (rel.refKind !== 'section') continue
      for (const targetId of rel.targetRecipeIds) {
        if (!recipeIds.has(targetId)) {
          diagnostics.push({
            severity: 'error',
            code: 'TSP_IR_UNKNOWN_REF_TARGET_RECIPE',
            recipeId: rel.fromRecipeId,
            modelName: rel.fromModel,
            fieldName: rel.fieldPath,
            message: `Field '${rel.fromModel}.${rel.fieldPath}' in recipe '${rel.fromRecipeId}' targets unknown recipe '${targetId}'.`,
          })
        }
      }
    }
  }

  // Detect cycles in recipe-level section-ref graph (warning)
  const adj = new Map<string, Set<string>>()
  for (const id of recipeIds) {
    adj.set(id, new Set())
  }
  for (const rel of ir.relations) {
    if (rel.refKind !== 'section') continue
    const neighbors = adj.get(rel.fromRecipeId)
    if (!neighbors) continue
    for (const tgt of rel.targetRecipeIds) {
      if (recipeIds.has(tgt)) neighbors.add(tgt)
    }
  }

  const visitState = new Map<string, 0 | 1 | 2>()
  const dfsCycle = (node: string, trail: string[]): void => {
    const state = visitState.get(node) ?? 0
    if (state === 2) return
    if (state === 1) {
      const cycleStart = trail.indexOf(node)
      const cyclePath = [...trail.slice(cycleStart >= 0 ? cycleStart : 0), node].join(' -> ')
      diagnostics.push({
        severity: 'warning',
        code: 'TSP_IR_GRAPH_CYCLE_WARNING',
        recipeId: node,
        message: `Circular section-ref relationship detected across recipes: ${cyclePath}`,
      })
      return
    }
    visitState.set(node, 1)
    for (const next of adj.get(node) ?? []) {
      dfsCycle(next, [...trail, node])
    }
    visitState.set(node, 2)
  }

  for (const id of Array.from(recipeIds).sort()) {
    if ((visitState.get(id) ?? 0) === 0) {
      dfsCycle(id, [])
    }
  }

  const errors = diagnostics.filter((d) => d.severity === 'error')
  const warnings = diagnostics.filter((d) => d.severity === 'warning')
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    diagnostics,
  }
}
