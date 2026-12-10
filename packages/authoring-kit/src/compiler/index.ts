/**
 * Structured 4-Stage TypeSpec (`.tsp`) Authoring Spec Compiler (`@oa-sdk/authoring-kit/compiler`):
 *   1. Frontend Parser (TypeSpec AST + `@oa-sdk/codegen/typespec` + `// @md.*` pragmas)
 *   2. Normalizer -> Canonical IR (`authoring-tsp-ir/v1`, BLAKE3 sealed)
 *   3. 9-Rule Fail-Closed Semantic Analyzer (`validateAuthoringSpecIr`)
 *   4. Pluggable Target Emitters (`TspEmitterRegistry`)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { blake3Unkeyed, computeFileTransferSeal, formatBlake3Seal } from '../hash-spec-v1.js'
import { TspRecipeMetaConfigZodSchema, type TspRecipeMetaConfig } from '../tsp.js'
import {
  type CompilerTargetId,
  createDefaultTspEmitterRegistry,
  renderMermaidFromIr,
  type TspEmittedArtifact,
  type TspEmitterRegistry,
} from './emitters.js'
import { parseAndLowerAuthoringTsp } from './frontend.js'
import type { AuthoringSpecIr, CompilerDiagnostic } from './ir.js'
import { type IrValidationResult, validateAuthoringSpecIr } from './validator.js'

export {
  AUTHORING_TSP_IR_FORMAT,
  AuthoringSpecIrZodSchema,
  type AuthoringSpecIr,
  type CompilerDiagnostic,
  type CompilerDiagnosticCode,
  type CompilerDiagnosticSeverity,
  CompilerDiagnosticZodSchema,
  type IrAliasNode,
  type IrDomainConfig,
  type IrFieldNode,
  type IrFieldSemanticMeta,
  type IrHeadingFormat,
  type IrModelNode,
  type IrProseSlotNode,
  type IrRecipeConnectivity,
  type IrRecipeNode,
  type IrRecipePragmaHeader,
  type IrRefTarget,
  type IrRelationEdge,
  type IrSemanticRole,
  type IrSourceLocation,
} from './ir.js'
export {
  extractFieldPragmas,
  extractFileDomainPragma,
  extractModelPragmas,
  offsetToLineNumber,
  type ParsedDomainPragma,
  type ParsedFieldPragmas,
  type ParsedModelPragmas,
  parsePragmaKeyValues,
} from './pragma.js'
export { parseAndLowerAuthoringTsp, type FrontendCompileInput, type FrontendCompileOutput } from './frontend.js'
export { type IrValidationResult, validateAuthoringSpecIr } from './validator.js'
export {
  type CompilerTargetId,
  createDefaultTspEmitterRegistry,
  createSealedEmittedArtifact,
  domainProfileEmitter,
  irJsonEmitter,
  jsonSchemaEmitter,
  mdMetaRecipesEmitter,
  mermaidGraphEmitter,
  renderMermaidFromIr,
  standaloneGuardsEmitter,
  type TspEmittedArtifact,
  type TspEmitterContext,
  type TspEmitterPathsOptions,
  TspEmitterRegistry,
  type TspTargetEmitter,
  typesDtsEmitter,
} from './emitters.js'

export interface AuthoringCompilerOptions {
  readonly entrypoint: string
  readonly outDir: string
  readonly models?: readonly string[]
  readonly fileNamesByModel?: Readonly<Record<string, string>>
  readonly schemaIdsByModel?: Readonly<Record<string, string>>
  readonly closedObjects?: boolean
  readonly normalizeSingleEnumToConst?: boolean
  readonly emitTypesPath?: string
  readonly emitGuardsDir?: string
  readonly includeAssertions?: boolean
  readonly typeImportSpecifier?: string
  readonly emitRecipes?: boolean
  readonly emitProfilePath?: string
  readonly emitIrPath?: string
  readonly emitMermaidPath?: string
  readonly recipesMetaPath?: string
  readonly recipesMeta?: TspRecipeMetaConfig
  readonly targets?: readonly (CompilerTargetId | (string & {}))[]
  readonly registry?: TspEmitterRegistry
  readonly allowSemanticErrors?: boolean
  readonly dryRun?: boolean
}

export interface AuthoringCompilerResult {
  readonly ok: boolean
  readonly entrypoint: string
  readonly ir: AuthoringSpecIr
  readonly validation: IrValidationResult
  readonly targets: readonly string[]
  readonly sourceFiles: readonly string[]
  readonly sourceSeals: Readonly<Record<string, `b3:${string}`>>
  readonly manifestTransferSeal: `b3:${string}`
  readonly models: readonly string[]
  readonly artifacts: readonly TspEmittedArtifact[]
  readonly writtenPaths: readonly string[]
  readonly dryRun: boolean
}

export interface AuthoringCompilerDriftIssue {
  readonly filePath: string
  readonly kind: TspEmittedArtifact['kind']
  readonly targetId: string
  readonly reason: 'missing' | 'modified'
  readonly expectedSeal: `b3:${string}`
  readonly actualSeal?: `b3:${string}`
}

export interface AuthoringCompilerDriftResult {
  readonly ok: boolean
  readonly entrypoint: string
  readonly irDigest: `b3:${string}`
  readonly validation: IrValidationResult
  readonly checkedCount: number
  readonly manifestTransferSeal: `b3:${string}`
  readonly issues: readonly AuthoringCompilerDriftIssue[]
}

export interface AuthoringInspectOptions {
  readonly entrypoint: string
  readonly models?: readonly string[]
  readonly recipesMetaPath?: string
  readonly recipesMeta?: TspRecipeMetaConfig
}

export interface AuthoringInspectResult {
  readonly ok: boolean
  readonly ir: AuthoringSpecIr
  readonly validation: IrValidationResult
  readonly mermaid: string
}

function resolveTypeImportSpecifier(
  emitTypesPath: string | undefined,
  emitGuardsDir: string | undefined,
  explicitSpecifier: string | undefined,
): string {
  if (explicitSpecifier) return explicitSpecifier
  if (!emitTypesPath || !emitGuardsDir) return './types.js'
  let rel = relative(resolve(emitGuardsDir), resolve(emitTypesPath)).replace(/\\/g, '/')
  if (rel.endsWith('.d.ts')) {
    rel = `${rel.slice(0, -'.d.ts'.length)}.js`
  } else if (rel.endsWith('.ts')) {
    rel = `${rel.slice(0, -'.ts'.length)}.js`
  }
  return rel.startsWith('.') ? rel : `./${rel}`
}

function loadOptionalRecipesMeta(options: {
  readonly recipesMeta?: TspRecipeMetaConfig
  readonly recipesMetaPath?: string
}): TspRecipeMetaConfig | undefined {
  if (options.recipesMeta) return options.recipesMeta
  if (!options.recipesMetaPath) return undefined
  const raw = JSON.parse(readFileSync(resolve(options.recipesMetaPath), 'utf8')) as unknown
  return TspRecipeMetaConfigZodSchema.parse(raw)
}

function computeManifestSeal(seals: Readonly<Record<string, `b3:${string}`>>): `b3:${string}` {
  const canonical = Object.keys(seals)
    .sort()
    .map((k) => `${k}\0${seals[k]}`)
    .join('\n')
  return formatBlake3Seal(blake3Unkeyed(canonical))
}

function formatSemanticErrorsMessage(
  entrypoint: string,
  diagnostics: readonly CompilerDiagnostic[],
): string {
  const lines = diagnostics.map((d) => {
    const loc = d.filePath ? ` (${d.filePath}${d.line ? `:${d.line}` : ''})` : ''
    return `- [${d.code}]${loc} ${d.message}`
  })
  return `TypeSpec semantic validation failed for '${entrypoint}':\n${lines.join('\n')}`
}

function resolveTargetList(
  options: AuthoringCompilerOptions,
  ir: AuthoringSpecIr,
): string[] {
  if (options.targets && options.targets.length > 0) {
    return [...options.targets]
  }
  const targets: string[] = ['json-schema']
  if (options.emitTypesPath) targets.push('types-dts')
  if (options.emitGuardsDir) targets.push('standalone-guards')
  if (options.emitRecipes !== false && ir.recipes.length > 0) targets.push('md-meta-recipes')
  if (options.emitProfilePath) targets.push('domain-profile')
  if (options.emitIrPath) targets.push('ir-json')
  if (options.emitMermaidPath) targets.push('mermaid-graph')
  return targets
}

/**
 * Inspects a `.tsp` authoring spec by running Stages 1–3 (AST/Pragmas -> Canonical IR -> 9-Rule Validator)
 * without emitting target files.
 */
export async function inspectAuthoringSpecIr(
  options: AuthoringInspectOptions,
): Promise<AuthoringInspectResult> {
  const loadedMeta = loadOptionalRecipesMeta(options)
  const frontend = await parseAndLowerAuthoringTsp({
    entrypoint: options.entrypoint,
    ...(options.models ? { models: options.models } : {}),
    ...(loadedMeta ? { recipesMeta: loadedMeta } : {}),
  })
  const validation = validateAuthoringSpecIr(frontend.ir)
  return {
    ok: validation.valid,
    ir: frontend.ir,
    validation,
    mermaid: renderMermaidFromIr(frontend.ir),
  }
}

/**
 * Runs all 4 stages of the TypeSpec Authoring Spec Compiler and writes sealed outputs (unless `dryRun: true`).
 * Fails closed if semantic validation produces errors (unless `allowSemanticErrors: true`).
 */
export async function compileAuthoringSpecPipeline(
  options: AuthoringCompilerOptions,
): Promise<AuthoringCompilerResult> {
  const loadedMeta = loadOptionalRecipesMeta(options)
  const computedTypeImport = resolveTypeImportSpecifier(
    options.emitTypesPath,
    options.emitGuardsDir,
    options.typeImportSpecifier,
  )

  const frontend = await parseAndLowerAuthoringTsp({
    entrypoint: options.entrypoint,
    ...(options.models ? { models: options.models } : {}),
    ...(options.schemaIdsByModel ? { schemaIdsByModel: options.schemaIdsByModel } : {}),
    closedObjects: options.closedObjects !== false,
    normalizeSingleEnumToConst: options.normalizeSingleEnumToConst !== false,
    includeTypes: Boolean(options.emitTypesPath),
    includeGuards: Boolean(options.emitGuardsDir),
    includeAssertions: options.includeAssertions !== false,
    ...(options.emitGuardsDir ? { guardsOutDir: resolve(options.emitGuardsDir) } : {}),
    typeImportSpecifier: computedTypeImport,
    ...(loadedMeta ? { recipesMeta: loadedMeta } : {}),
  })

  const validation = validateAuthoringSpecIr(frontend.ir)
  if (!validation.valid && !options.allowSemanticErrors) {
    throw new Error(formatSemanticErrorsMessage(frontend.ir.entrypoint, validation.errors))
  }

  const registry = options.registry ?? createDefaultTspEmitterRegistry()
  const targetIds = resolveTargetList(options, frontend.ir)
  const artifacts = registry.emitSelected(targetIds, {
    ir: frontend.ir,
    jsonSchemas: frontend.jsonSchemas,
    ...(frontend.typesDts !== undefined ? { typesDts: frontend.typesDts } : {}),
    ...(frontend.guardArtifacts !== undefined ? { guardArtifacts: frontend.guardArtifacts } : {}),
    options: {
      outDir: options.outDir,
      ...(options.fileNamesByModel ? { fileNamesByModel: options.fileNamesByModel } : {}),
      ...(options.emitTypesPath ? { emitTypesPath: options.emitTypesPath } : {}),
      ...(options.emitGuardsDir ? { emitGuardsDir: options.emitGuardsDir } : {}),
      ...(options.emitProfilePath ? { emitProfilePath: options.emitProfilePath } : {}),
      ...(options.emitIrPath ? { emitIrPath: options.emitIrPath } : {}),
      ...(options.emitMermaidPath ? { emitMermaidPath: options.emitMermaidPath } : {}),
    },
  })

  const outputSeals: Record<string, `b3:${string}`> = {}
  const writtenPaths: string[] = []
  const dryRun = options.dryRun === true

  for (const art of artifacts) {
    outputSeals[art.filePath] = art.transferSeal
    if (!dryRun && validation.valid) {
      mkdirSync(dirname(art.filePath), { recursive: true })
      writeFileSync(art.filePath, art.content, 'utf8')
      writtenPaths.push(art.filePath)
    }
  }

  return {
    ok: validation.valid,
    entrypoint: frontend.ir.entrypoint,
    ir: frontend.ir,
    validation,
    targets: targetIds,
    sourceFiles: frontend.ir.sourceFiles,
    sourceSeals: frontend.ir.sourceSeals,
    manifestTransferSeal: computeManifestSeal(outputSeals),
    models: Object.keys(frontend.jsonSchemas),
    artifacts,
    writtenPaths,
    dryRun,
  }
}

/**
 * Verifies zero drift between `.tsp` SSOT + IR and all emitted artifacts on disk via BLAKE3 (`b3:`).
 */
export async function checkAuthoringSpecDrift(
  options: AuthoringCompilerOptions,
): Promise<AuthoringCompilerDriftResult> {
  const compiled = await compileAuthoringSpecPipeline({
    ...options,
    dryRun: true,
    allowSemanticErrors: true,
  })
  const issues: AuthoringCompilerDriftIssue[] = []

  for (const expected of compiled.artifacts) {
    if (!existsSync(expected.filePath)) {
      issues.push({
        filePath: expected.filePath,
        kind: expected.kind,
        targetId: expected.targetId,
        reason: 'missing',
        expectedSeal: expected.transferSeal,
      })
      continue
    }
    const actualSeal = computeFileTransferSeal(readFileSync(expected.filePath))
    if (actualSeal !== expected.transferSeal) {
      issues.push({
        filePath: expected.filePath,
        kind: expected.kind,
        targetId: expected.targetId,
        reason: 'modified',
        expectedSeal: expected.transferSeal,
        actualSeal,
      })
    }
  }

  return {
    ok: compiled.validation.valid && issues.length === 0,
    entrypoint: compiled.entrypoint,
    irDigest: compiled.ir.irDigest,
    validation: compiled.validation,
    checkedCount: compiled.artifacts.length,
    manifestTransferSeal: compiled.manifestTransferSeal,
    issues,
  }
}
