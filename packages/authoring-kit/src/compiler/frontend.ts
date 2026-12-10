/**
 * Stage 1 & 2 Frontend: TypeSpec AST + `@oa-sdk/codegen/typespec` + `// @md.*` Pragma Normalizer
 * producing the canonical `AuthoringSpecIr` (`authoring-tsp-ir/v1`).
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blake3Unkeyed, computeFileTransferSeal, formatBlake3Seal } from '../hash-spec-v1.js'
import type { TspRecipeMetaConfig, TspRecipeModelMapping } from '../tsp.js'
import {
  AUTHORING_TSP_IR_FORMAT,
  type AuthoringSpecIr,
  type CompilerDiagnostic,
  type IrDomainConfig,
  type IrFieldNode,
  type IrFieldSemanticMeta,
  type IrGuardArtifactLike,
  type IrModelNode,
  type IrProseSlotNode,
  type IrRecipeConnectivity,
  type IrRecipeNode,
  type IrRelationEdge,
} from './ir.js'
import {
  extractFieldPragmas,
  extractFileDomainPragma,
  extractModelPragmas,
  offsetToLineNumber,
  type ParsedModelPragmas,
} from './pragma.js'

export interface FrontendCompileInput {
  readonly entrypoint: string
  readonly models?: readonly string[]
  readonly schemaIdsByModel?: Readonly<Record<string, string>>
  readonly closedObjects?: boolean
  readonly normalizeSingleEnumToConst?: boolean
  readonly includeTypes?: boolean
  readonly includeGuards?: boolean
  readonly includeAssertions?: boolean
  readonly guardsOutDir?: string
  readonly typeImportSpecifier?: string
  readonly recipesMeta?: TspRecipeMetaConfig
}

export interface FrontendCompileOutput {
  readonly ir: AuthoringSpecIr
  readonly componentSchemas: Readonly<Record<string, Record<string, unknown>>>
  readonly jsonSchemas: Readonly<Record<string, Record<string, unknown>>>
  readonly typesDts?: string
  readonly guardArtifacts?: readonly IrGuardArtifactLike[]
}

const ROOT_OBSERVER_SUFFIX_RE = /(?:-relation|-binding|-link|-observer)$/

interface CollectedAstMetadata {
  readonly modelOffsets: ReadonlyMap<string, { filePath: string; pos: number; line: number }>
  readonly fieldOffsets: ReadonlyMap<
    string,
    ReadonlyMap<string, { filePath: string; pos: number; line: number }>
  >
  readonly modelPragmas: ReadonlyMap<string, ParsedModelPragmas>
  readonly fieldSemantics: ReadonlyMap<string, ReadonlyMap<string, IrFieldSemanticMeta>>
  readonly domainConfig: Partial<IrDomainConfig>
  readonly parseDiagnostics: readonly CompilerDiagnostic[]
}

function resolveSchemaNode(
  node: unknown,
  componentSchemas: Readonly<Record<string, Record<string, unknown>>>,
  seen = new Set<string>(),
): { readonly resolved: Record<string, unknown>; readonly refModel?: string } {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return { resolved: {} }
  }
  const rec = node as Record<string, unknown>
  if (typeof rec.$ref === 'string') {
    const refName = rec.$ref.split('/').pop()
    if (refName && !seen.has(refName) && refName in componentSchemas) {
      seen.add(refName)
      const inner = resolveSchemaNode(componentSchemas[refName], componentSchemas, seen)
      return {
        resolved: inner.resolved,
        refModel: inner.refModel ?? refName,
      }
    }
  }
  return { resolved: rec }
}

function inferIrFieldShape(
  rawProp: Record<string, unknown>,
  resolved: Record<string, unknown>,
  semantic?: IrFieldSemanticMeta,
): {
  readonly valueType: string
  readonly enumValues?: readonly string[]
  readonly constValue?: string
} {
  if (typeof resolved.const === 'string') {
    return {
      valueType: 'enum',
      enumValues: [resolved.const],
      constValue: resolved.const,
    }
  }
  if (Array.isArray(resolved.enum) && resolved.enum.every((v) => typeof v === 'string')) {
    return {
      valueType: 'enum',
      enumValues: resolved.enum as string[],
    }
  }
  if (semantic?.role === 'identity') {
    return { valueType: 'string' }
  }
  if (resolved.type === 'array') {
    const items = resolved.items as Record<string, unknown> | undefined
    if (items?.type === 'number' || items?.type === 'integer') {
      return { valueType: 'number[]' }
    }
    return { valueType: 'string[]' }
  }
  if (resolved.type === 'integer') return { valueType: 'integer' }
  if (resolved.type === 'number') return { valueType: 'number' }
  if (resolved.type === 'boolean') return { valueType: 'boolean' }
  if (resolved.type === 'object') return { valueType: 'object' }
  if (Array.isArray(rawProp.anyOf) && rawProp.anyOf.length > 0) {
    return { valueType: 'string' }
  }
  return { valueType: 'string' }
}

function extractAstAndPragmas(
  sourceFilesMap: ReadonlyMap<string, { readonly statements?: readonly unknown[] }>,
): CollectedAstMetadata {
  const modelOffsets = new Map<string, { filePath: string; pos: number; line: number }>()
  const fieldOffsets = new Map<
    string,
    Map<string, { filePath: string; pos: number; line: number }>
  >()
  const modelPragmas = new Map<string, ParsedModelPragmas>()
  const fieldSemantics = new Map<string, Map<string, IrFieldSemanticMeta>>()
  const parseDiagnostics: CompilerDiagnostic[] = []
  let domainConfig: Partial<IrDomainConfig> = {}

  const visitStatements = (
    stmts: readonly unknown[] | undefined,
    filePath: string,
    text: string,
  ): void => {
    if (!Array.isArray(stmts)) return
    for (const rawStmt of stmts) {
      if (!rawStmt || typeof rawStmt !== 'object') continue
      const stmt = rawStmt as {
        id?: { sv?: string; pos?: number }
        pos?: number
        properties?: readonly { id?: { sv?: string; pos?: number }; pos?: number }[]
        statements?: readonly unknown[]
      }

      if (Array.isArray(stmt.properties) && stmt.id?.sv && typeof stmt.pos === 'number') {
        const modelName = stmt.id.sv
        modelOffsets.set(modelName, {
          filePath,
          pos: stmt.pos,
          line: offsetToLineNumber(text, stmt.pos),
        })
        const parsedModel = extractModelPragmas(text, stmt.pos, filePath, stmt.id.pos)
        parseDiagnostics.push(...parsedModel.diagnostics)
        modelPragmas.set(modelName, parsedModel)

        const fOffsets = new Map<string, { filePath: string; pos: number; line: number }>()
        const fSem = new Map<string, IrFieldSemanticMeta>()
        for (const prop of stmt.properties) {
          const propName = prop.id?.sv
          if (!propName || typeof prop.pos !== 'number') continue
          fOffsets.set(propName, {
            filePath,
            pos: prop.pos,
            line: offsetToLineNumber(text, prop.pos),
          })
          const parsedProp = extractFieldPragmas(text, prop.pos, filePath, prop.id?.pos)
          parseDiagnostics.push(...parsedProp.diagnostics)
          if (parsedProp.semantic) {
            fSem.set(propName, parsedProp.semantic)
          }
        }
        fieldOffsets.set(modelName, fOffsets)
        fieldSemantics.set(modelName, fSem)
      }

      if (Array.isArray(stmt.statements)) {
        visitStatements(stmt.statements, filePath, text)
      }
    }
  }

  for (const [filePath, sf] of sourceFilesMap.entries()) {
    if (!filePath || filePath.replace(/\\/g, '/').includes('/node_modules/')) continue
    if (!existsSync(filePath)) continue
    const text = readFileSync(filePath, 'utf8')
    const domainRes = extractFileDomainPragma(text, filePath)
    parseDiagnostics.push(...domainRes.diagnostics)
    if (domainRes.domain) {
      domainConfig = { ...domainConfig, ...domainRes.domain }
    }
    visitStatements(sf.statements, filePath, text)
  }

  return {
    modelOffsets,
    fieldOffsets,
    modelPragmas,
    fieldSemantics,
    domainConfig,
    parseDiagnostics,
  }
}

function buildIrModel(
  modelName: string,
  componentSchemas: Readonly<Record<string, Record<string, unknown>>>,
  astMeta: CollectedAstMetadata,
): IrModelNode {
  const schema = componentSchemas[modelName]!
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required.map(String) : [])
  const modelSemMap = astMeta.fieldSemantics.get(modelName)
  const fOffMap = astMeta.fieldOffsets.get(modelName)

  const fields: IrFieldNode[] = Object.keys(props).map((propName) => {
    const rawProp = props[propName]!
    const { resolved, refModel } = resolveSchemaNode(rawProp, componentSchemas)
    const semantic = modelSemMap?.get(propName)
    const { valueType, enumValues, constValue } = inferIrFieldShape(rawProp, resolved, semantic)
    const description =
      (typeof rawProp.description === 'string' && rawProp.description) ||
      (typeof resolved.description === 'string' && resolved.description) ||
      undefined
    const loc = fOffMap?.get(propName)

    return {
      name: propName,
      required: semantic?.required ?? requiredSet.has(propName),
      valueType,
      ...(description ? { description } : {}),
      ...(enumValues ? { enumValues } : {}),
      ...(constValue !== undefined ? { constValue } : {}),
      ...(typeof resolved.pattern === 'string' ? { pattern: resolved.pattern } : {}),
      ...(typeof resolved.minLength === 'number' ? { minLength: resolved.minLength } : {}),
      ...(typeof resolved.maxLength === 'number' ? { maxLength: resolved.maxLength } : {}),
      ...(typeof resolved.minimum === 'number' ? { min: resolved.minimum } : {}),
      ...(typeof resolved.maximum === 'number' ? { max: resolved.maximum } : {}),
      ...(refModel ? { refModel } : {}),
      ...(semantic ? { semantic } : {}),
      ...(loc ? { location: { filePath: loc.filePath, line: loc.line, offset: loc.pos } } : {}),
    }
  })

  const modelLoc = astMeta.modelOffsets.get(modelName)
  const modelPragma = astMeta.modelPragmas.get(modelName)?.recipe
  const description = typeof schema.description === 'string' ? schema.description : undefined

  return {
    name: modelName,
    ...(description ? { description } : {}),
    fields,
    ...(modelLoc
      ? { location: { filePath: modelLoc.filePath, line: modelLoc.line, offset: modelLoc.pos } }
      : {}),
    ...(modelPragma ? { recipePragma: modelPragma } : {}),
  }
}

function mergeFieldAnnotation(
  field: IrFieldNode,
  override?: NonNullable<TspRecipeModelMapping['sectionFieldMeta']>[string],
): IrFieldNode {
  if (!override) return field
  const nextSemantic: IrFieldSemanticMeta = {
    ...(field.semantic ?? {}),
    ...(override.column ? { column: override.column } : {}),
    ...(override.role ? { role: override.role } : {}),
    ...(typeof override.writable === 'boolean' ? { writable: override.writable } : {}),
    ...(typeof override.required === 'boolean' ? { required: override.required } : {}),
    ...(override.aggregation ? { aggregation: override.aggregation } : {}),
    ...(override.aliases ? { aliases: override.aliases } : {}),
    ...(override.refTarget ? { refTarget: override.refTarget } : {}),
  }
  return {
    ...field,
    required: override.required ?? field.required,
    semantic: nextSemantic,
  }
}

function resolveGraphRole(
  recipeId: string,
  explicitRole: 'entity' | 'root-observer' | undefined,
  fields: readonly IrFieldNode[],
): 'entity' | 'root-observer' {
  if (explicitRole) return explicitRole
  const hasOutgoingRef = fields.some(
    (f) => f.semantic?.role === 'section-ref' && (f.semantic.refTarget?.targetSchemas?.length ?? 0) > 0,
  )
  if (hasOutgoingRef && ROOT_OBSERVER_SUFFIX_RE.test(recipeId)) {
    return 'root-observer'
  }
  return 'entity'
}

/**
 * Compiles `.tsp` entrypoint into TypeSpec AST, normalized Draft 2020-12 schemas,
 * and lowers everything into canonical `AuthoringSpecIr`.
 */
export async function parseAndLowerAuthoringTsp(
  input: FrontendCompileInput,
): Promise<FrontendCompileOutput> {
  const { compileTypeSpecInMemory, compileTypeSpecToJsonSchemas } = await import(
    '@oa-sdk/codegen/typespec'
  )

  const absEntry = resolve(input.entrypoint)
  const [inMemory, compiled] = await Promise.all([
    compileTypeSpecInMemory(absEntry, {
      openApiVersion: '3.1.0',
      omitUnreachableTypes: false,
    }),
    compileTypeSpecToJsonSchemas(absEntry, {
      ...(input.models && input.models.length > 0 ? { models: input.models } : {}),
      ...(input.schemaIdsByModel ? { schemaIds: input.schemaIdsByModel } : {}),
      closedObjects: input.closedObjects !== false,
      normalizeSingleEnumToConst: input.normalizeSingleEnumToConst !== false,
      includeTypes: input.includeTypes === true,
      includeGuards: input.includeGuards === true,
      includeAssertions: input.includeAssertions !== false,
      ...(input.guardsOutDir ? { guardsOutDir: input.guardsOutDir } : {}),
      ...(input.typeImportSpecifier ? { typeImportSpecifier: input.typeImportSpecifier } : {}),
    }),
  ])

  const astMeta = extractAstAndPragmas(
    inMemory.program.sourceFiles as ReadonlyMap<string, { readonly statements?: readonly unknown[] }>,
  )

  const modelNames = Object.keys(compiled.componentSchemas).sort()
  const irModels = modelNames.map((name) =>
    buildIrModel(name, compiled.componentSchemas, astMeta),
  )
  const modelByName = new Map(irModels.map((m) => [m.name, m]))

  const recipeList: IrRecipeNode[] = []
  const recipeById = new Map<string, IrRecipeNode>()

  // First collect recipes declared via inline // @md.recipe pragmas
  for (const model of irModels) {
    const pragma = model.recipePragma
    if (!pragma) continue
    const parsedModel = astMeta.modelPragmas.get(model.name)
    const fmModel = pragma.frontmatterModel ? modelByName.get(pragma.frontmatterModel) : undefined
    const proseSlots: IrProseSlotNode[] = [...(parsedModel?.proseSlots ?? [])]
    const connectivity: IrRecipeConnectivity | undefined = parsedModel?.connectivity
    const graphRole = resolveGraphRole(pragma.id, pragma.graphRole, model.fields)

    const node: IrRecipeNode = {
      id: pragma.id,
      name: pragma.name ?? model.name,
      description: model.description ?? `${model.name} recipe`,
      purpose: pragma.purpose ?? model.description ?? `${model.name} specification`,
      version: pragma.version ?? astMeta.domainConfig.version ?? '1.0.0',
      sectionModel: model.name,
      ...(pragma.frontmatterModel ? { frontmatterModel: pragma.frontmatterModel } : {}),
      ...(pragma.canonicalId ? { canonicalId: pragma.canonicalId } : {}),
      ...(pragma.whenToUse ? { whenToUse: pragma.whenToUse } : {}),
      ...(pragma.authoringGuidelines ? { authoringGuidelines: pragma.authoringGuidelines } : {}),
      ...(pragma.tags ? { tags: pragma.tags } : {}),
      ...(pragma.owner ?? astMeta.domainConfig.owner
        ? { owner: pragma.owner ?? astMeta.domainConfig.owner }
        : {}),
      ...(pragma.discriminators ? { discriminators: pragma.discriminators } : {}),
      ...(pragma.filePatterns ? { filePatterns: pragma.filePatterns } : {}),
      graphRole,
      frontmatterFields: fmModel ? fmModel.fields : [],
      sectionFields: model.fields,
      proseSlots,
      ...(connectivity ? { connectivity } : {}),
      source: 'pragma',
    }
    recipeList.push(node)
    recipeById.set(node.id, node)
  }

  // Merge external recipesMeta overrides or standalone entries when provided
  if (input.recipesMeta) {
    for (const mapping of input.recipesMeta.recipes) {
      const existing = recipeById.get(mapping.id)
      const secModel = modelByName.get(mapping.sectionModel)
      const fmModel = mapping.frontmatterModel ? modelByName.get(mapping.frontmatterModel) : undefined

      const fmFields = (fmModel?.fields ?? existing?.frontmatterFields ?? []).map((f) =>
        mergeFieldAnnotation(f, mapping.frontmatterFieldMeta?.[f.name]),
      )
      const secFields = (secModel?.fields ?? existing?.sectionFields ?? []).map((f) =>
        mergeFieldAnnotation(f, mapping.sectionFieldMeta?.[f.name]),
      )
      const proseSlots: IrProseSlotNode[] =
        mapping.proseSlots?.map((s) => ({
          id: s.id,
          labels: [...s.labels],
          ...(s.column ? { column: s.column } : {}),
          format: s.format,
          required: s.required,
          writable: s.writable,
          ...(s.description ? { description: s.description } : {}),
        })) ?? [...(existing?.proseSlots ?? [])]

      const node: IrRecipeNode = {
        id: mapping.id,
        name: mapping.name,
        description: mapping.description,
        purpose: mapping.purpose,
        version: mapping.version,
        sectionModel: mapping.sectionModel,
        ...(mapping.frontmatterModel ? { frontmatterModel: mapping.frontmatterModel } : {}),
        ...(mapping.canonicalId ? { canonicalId: mapping.canonicalId } : {}),
        ...(mapping.whenToUse ? { whenToUse: mapping.whenToUse } : {}),
        ...(mapping.authoringGuidelines ? { authoringGuidelines: mapping.authoringGuidelines } : {}),
        ...(mapping.tags ? { tags: mapping.tags } : {}),
        ...(mapping.owner ? { owner: mapping.owner } : {}),
        ...(mapping.discriminators ? { discriminators: mapping.discriminators } : {}),
        ...(mapping.filePatterns ? { filePatterns: mapping.filePatterns } : {}),
        graphRole: resolveGraphRole(mapping.id, existing?.graphRole, secFields),
        frontmatterFields: fmFields,
        sectionFields: secFields,
        proseSlots,
        ...(mapping.connectivity
          ? { connectivity: mapping.connectivity }
          : existing?.connectivity
            ? { connectivity: existing.connectivity }
            : {}),
        source: 'recipes-meta',
      }

      if (existing) {
        const idx = recipeList.findIndex((r) => r.id === existing.id)
        recipeList[idx] = node
      } else {
        recipeList.push(node)
      }
      recipeById.set(node.id, node)
    }
  }

  // Derive cross-recipe relationship edges
  const relations: IrRelationEdge[] = []
  for (const recipe of recipeList) {
    for (const field of recipe.sectionFields) {
      const refTarget = field.semantic?.refTarget
      if (!refTarget) continue
      if (field.semantic?.role !== 'section-ref' && field.semantic?.role !== 'resource-path') {
        continue
      }
      relations.push({
        fromRecipeId: recipe.id,
        fromModel: recipe.sectionModel,
        fieldPath: field.name,
        refKind: refTarget.kind,
        targetRecipeIds: [...(refTarget.targetSchemas ?? [])],
        required: field.required,
      })
    }
  }

  const rootObserverRecipes = recipeList
    .filter((r) => r.graphRole === 'root-observer')
    .map((r) => r.id)
    .sort()

  const resolvedDefaultSchemaId = astMeta.domainConfig.defaultSchemaId ?? recipeList[0]?.id
  const domain: IrDomainConfig = {
    ...(astMeta.domainConfig.id ? { id: astMeta.domainConfig.id } : {}),
    ...(astMeta.domainConfig.name ? { name: astMeta.domainConfig.name } : {}),
    version: astMeta.domainConfig.version ?? '1.0.0',
    ...(astMeta.domainConfig.description ? { description: astMeta.domainConfig.description } : {}),
    ...(astMeta.domainConfig.purpose ? { purpose: astMeta.domainConfig.purpose } : {}),
    ...(astMeta.domainConfig.owner ? { owner: astMeta.domainConfig.owner } : {}),
    ...(input.recipesMeta?.sourceLabel ?? astMeta.domainConfig.sourceLabel
      ? { sourceLabel: input.recipesMeta?.sourceLabel ?? astMeta.domainConfig.sourceLabel }
      : {}),
    ...(input.recipesMeta?.canonicalArtifacts ?? astMeta.domainConfig.canonicalArtifacts
      ? {
          canonicalArtifacts:
            input.recipesMeta?.canonicalArtifacts ?? astMeta.domainConfig.canonicalArtifacts,
        }
      : {}),
    registryFileName:
      input.recipesMeta?.registryFileName ?? astMeta.domainConfig.registryFileName ?? 'registry.json',
    ...(resolvedDefaultSchemaId ? { defaultSchemaId: resolvedDefaultSchemaId } : {}),
    consumerProfile: astMeta.domainConfig.consumerProfile ?? 'authoring',
    updatedAt: input.recipesMeta?.updatedAt ?? astMeta.domainConfig.updatedAt ?? '2026-12-10T00:00:00.000Z',
    ...(astMeta.domainConfig.tags ? { tags: astMeta.domainConfig.tags } : {}),
  }

  const sourceSeals: Record<string, `b3:${string}`> = {}
  for (const src of compiled.sourceFiles) {
    if (existsSync(src)) {
      sourceSeals[src] = computeFileTransferSeal(src)
    }
  }

  const irWithoutDigest = {
    format: AUTHORING_TSP_IR_FORMAT,
    entrypoint: compiled.entrypoint,
    sourceFiles: compiled.sourceFiles,
    sourceSeals,
    domain,
    aliases: compiled.namedAliases.map((a) => ({
      name: a.name,
      kind: a.kind,
      tsType: a.tsType,
      ...(a.literals ? { literals: [...a.literals] } : {}),
      ...(a.doc ? { doc: a.doc } : {}),
    })),
    models: irModels,
    recipes: recipeList,
    relations,
    rootObserverRecipes,
    parseDiagnostics: astMeta.parseDiagnostics,
  }

  const irDigest = formatBlake3Seal(blake3Unkeyed(JSON.stringify(irWithoutDigest)))
  const ir: AuthoringSpecIr = {
    ...irWithoutDigest,
    irDigest,
  }

  return {
    ir,
    componentSchemas: compiled.componentSchemas,
    jsonSchemas: compiled.jsonSchemas,
    ...(compiled.typesDts !== undefined ? { typesDts: compiled.typesDts } : {}),
    ...(compiled.guardArtifacts !== undefined ? { guardArtifacts: compiled.guardArtifacts } : {}),
  }
}
