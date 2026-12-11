/**
 * High-level TypeSpec (`.tsp`) SSOT wrapper built on top of the 4-stage
 * `@oa-sdk/authoring-kit/compiler` pipeline (`parseAndLowerAuthoringTsp` -> `validateAuthoringSpecIr` -> `TspEmitterRegistry`).
 */

import { z } from 'zod'
import { AUTH_POLICY_FORMAT } from '@oa-sdk/auth-gateway/auth'
import { AUTHORING_GUIDE_FORMAT } from './guide.js'
import { PROCEDURE_BLUEPRINT_FORMAT } from './blueprint.js'
import { PROMPT_PACK_FORMAT } from './prompt-pack.js'
import {
  checkAuthoringSpecDrift,
  compileAuthoringSpecPipeline,
  type AuthoringCompilerDriftIssue,
  type AuthoringSpecIr,
  type TspEmittedArtifact,
} from './compiler/index.js'
import type { IrValidationResult } from './compiler/validator.js'

export interface AuthoringKitTspContractAsset {
  readonly modelName: string
  readonly format: string
  readonly fileName: string
  readonly schemaId: string
}

export const AUTHORING_KIT_TSP_CONTRACTS: readonly AuthoringKitTspContractAsset[] = [
  {
    modelName: 'AuthoringGuideSpec',
    format: AUTHORING_GUIDE_FORMAT,
    fileName: 'authoring-guide.v1.schema.json',
    schemaId: 'https://oa-sdk.local/schemas/md-meta-authoring-guide.v1.schema.json',
  },
  {
    modelName: 'PromptPack',
    format: PROMPT_PACK_FORMAT,
    fileName: 'prompt-pack.v1.schema.json',
    schemaId: 'https://oa-sdk.local/schemas/md-meta-prompt-pack.v1.schema.json',
  },
  {
    modelName: 'ProcedureBlueprint',
    format: PROCEDURE_BLUEPRINT_FORMAT,
    fileName: 'procedure-blueprint.v1.schema.json',
    schemaId: 'https://oa-sdk.local/schemas/md-meta-procedure-blueprint.v1.schema.json',
  },
  {
    modelName: 'AuthPolicySpec',
    format: AUTH_POLICY_FORMAT,
    fileName: 'auth-policy.v1.schema.json',
    schemaId: 'https://oa-sdk.local/schemas/oa-auth-policy.v1.schema.json',
  },
] as const

export const TSP_RECIPE_META_FORMAT = 'md-meta-tsp-recipes/v1' as const

export const TspRecipeFieldAnnotationZodSchema = z.object({
  column: z.string().min(1).optional(),
  role: z
    .enum([
      'identity',
      'alias',
      'section-ref',
      'resource-path',
      'base-path',
      'metric',
      'category',
      'status',
      'none',
    ])
    .optional(),
  writable: z.boolean().optional(),
  required: z.boolean().optional(),
  aggregation: z.enum(['none', 'sum', 'avg', 'count', 'min', 'max', 'rate']).optional(),
  aliases: z.array(z.string().min(1)).optional(),
  refTarget: z
    .object({
      kind: z.enum(['section', 'resource', 'external']),
      targetSchemas: z.array(z.string().min(1)).optional(),
      allowAnchor: z.boolean().optional(),
    })
    .optional(),
})

export type TspRecipeFieldAnnotation = z.infer<typeof TspRecipeFieldAnnotationZodSchema>

export const TspRecipeProseSlotMetaZodSchema = z.object({
  id: z.string().min(1),
  labels: z.array(z.string().min(1)).min(1),
  column: z.string().min(1).optional(),
  format: z.enum(['text', 'lines', 'bullets', 'raw']).default('text'),
  required: z.boolean().default(true),
  writable: z.boolean().default(true),
  description: z.string().optional(),
})

export type TspRecipeProseSlotMeta = z.infer<typeof TspRecipeProseSlotMetaZodSchema>

export const TspRecipeModelMappingZodSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  purpose: z.string().min(1),
  version: z.string().min(1).default('1.0.0'),
  canonicalId: z.string().min(1).optional(),
  whenToUse: z.string().optional(),
  authoringGuidelines: z.array(z.string().min(1)).optional(),
  tags: z.array(z.string().min(1)).optional(),
  owner: z.string().optional(),
  discriminators: z.array(z.string().min(1)).optional(),
  filePatterns: z.array(z.string().min(1)).optional(),
  frontmatterModel: z.string().min(1).optional(),
  sectionModel: z.string().min(1),
  frontmatterFieldMeta: z.record(z.string(), TspRecipeFieldAnnotationZodSchema).optional(),
  sectionFieldMeta: z.record(z.string(), TspRecipeFieldAnnotationZodSchema).optional(),
  proseSlots: z.array(TspRecipeProseSlotMetaZodSchema).optional(),
  connectivity: z
    .object({
      identityUniqueness: z.enum(['off', 'document', 'per-facet', 'workspace']).optional(),
      sectionRefPolicy: z.enum(['off', 'warn', 'error']).optional(),
      resourcePathPolicy: z.enum(['off', 'warn', 'error']).optional(),
      proseLinkSync: z.enum(['off', 'warn', 'error']).optional(),
    })
    .optional(),
})

export type TspRecipeModelMapping = z.infer<typeof TspRecipeModelMappingZodSchema>

export const TspRecipeMetaConfigZodSchema = z.object({
  format: z.literal(TSP_RECIPE_META_FORMAT),
  sourceLabel: z.string().min(1).optional(),
  description: z.string().optional(),
  canonicalArtifacts: z.string().optional(),
  registryFileName: z.string().min(1).default('registry.json'),
  updatedAt: z.string().min(1).optional(),
  recipes: z.array(TspRecipeModelMappingZodSchema).min(1),
})

export type TspRecipeMetaConfig = z.infer<typeof TspRecipeMetaConfigZodSchema>

export interface TspCompileOptions {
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
  readonly dryRun?: boolean
}

export type TspEmittedFile = TspEmittedArtifact

export interface TspCompileResult {
  readonly ok: boolean
  readonly entrypoint: string
  readonly ir: AuthoringSpecIr
  readonly validation: IrValidationResult
  readonly sourceFiles: readonly string[]
  readonly sourceSeals: Readonly<Record<string, `b3:${string}`>>
  readonly manifestTransferSeal: `b3:${string}`
  readonly models: readonly string[]
  readonly emittedFiles: readonly TspEmittedFile[]
  readonly writtenPaths: readonly string[]
  readonly dryRun: boolean
}

export type TspDriftIssue = AuthoringCompilerDriftIssue

export interface TspDriftCheckResult {
  readonly ok: boolean
  readonly entrypoint: string
  readonly irDigest: `b3:${string}`
  readonly validation: IrValidationResult
  readonly checkedCount: number
  readonly manifestTransferSeal: `b3:${string}`
  readonly issues: readonly TspDriftIssue[]
}

export interface TspScaffoldOptions {
  readonly domainId: string
  readonly entityName?: string
  readonly relationName?: string
  readonly idPrefix?: string
}

/**
 * Compiles a pure TypeSpec (`.tsp`) entrypoint into Draft 2020-12 JSON Schemas,
 * optional `.d.ts` declarations, zero-eval standalone guards, inline pragma-derived `md-meta-schema-recipe/v1` + `registry.json`,
 * `md-meta-domain-profile/v1`, canonical IR JSON, and Mermaid relationship graph.
 */
export async function compileAuthoringTypeSpec(
  options: TspCompileOptions,
): Promise<TspCompileResult> {
  const res = await compileAuthoringSpecPipeline(options)
  return {
    ok: res.ok,
    entrypoint: res.entrypoint,
    ir: res.ir,
    validation: res.validation,
    sourceFiles: res.sourceFiles,
    sourceSeals: res.sourceSeals,
    manifestTransferSeal: res.manifestTransferSeal,
    models: res.models,
    emittedFiles: res.artifacts,
    writtenPaths: res.writtenPaths,
    dryRun: res.dryRun,
  }
}

/**
 * Verifies zero drift between `.tsp` SSOT and all emitted artifacts on disk
 * using unkeyed 256-bit BLAKE3 seals (`b3:`).
 */
export async function checkAuthoringTypeSpecDrift(
  options: TspCompileOptions,
): Promise<TspDriftCheckResult> {
  return checkAuthoringSpecDrift(options)
}

function toPascalCase(raw: string): string {
  return raw
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

/**
 * Generates an idiomatic single-file pure data-model `.tsp` starter template containing
 * `// @md.domain`, `// @md.recipe`, `// @md.field`, and `// @md.prose` pragmas.
 */
export function scaffoldDomainTypeSpec(options: TspScaffoldOptions): string {
  const pascal = toPascalCase(options.domainId) || 'Domain'
  const entityName = options.entityName ?? `${pascal}Item`
  const relationName = options.relationName ?? `${pascal}Link`
  const itemRecipeId = `${options.domainId}-item`
  const relRecipeId = `${options.domainId}-relation`
  const prefix = (options.idPrefix ?? pascal.slice(0, 4).toUpperCase()) || 'ITEM'

  return [
    `// @md.domain id=${options.domainId} name="${pascal} Domain Profile" version=1.0.0 owner="${options.domainId}/ops" defaultSchemaId=${itemRecipeId} consumerProfile=authoring tags="${options.domainId},tsp-ssot"`,
    `// Pure data-model TypeSpec SSOT (zero @service/@route). Compile via \`oa-authoring tsp compile\`.`,
    '',
    `/** Standard lifecycle status for '${options.domainId}' records. */`,
    `alias ${pascal}Status = "draft" | "review" | "active" | "deprecated";`,
    '',
    `/** Kind of relationship link between domain entities. */`,
    `alias ${pascal}LinkKind = "depends-on" | "references" | "extends";`,
    '',
    `@doc("Document-level YAML frontmatter inherited by all sections in '${options.domainId}'")`,
    `model ${pascal}Frontmatter {`,
    `  // @md.field column="Module ID" role=category`,
    `  @doc("Owning domain module or stream identifier")`,
    `  @minLength(1)`,
    `  moduleId: string;`,
    '',
    `  // @md.field column="Default Schema" role=category`,
    `  @doc("Default section recipe ID applied when YAML blocks omit schema=<id>")`,
    `  defaultSectionSchema?: string;`,
    '',
    `  // @md.field column="Owner" role=category`,
    `  @doc("Owning team or author handle")`,
    `  @minLength(1)`,
    `  owner: string;`,
    `}`,
    '',
    `// @md.recipe id=${itemRecipeId} name="${pascal} Item Recipe" version=1.0.0 frontmatter=${pascal}Frontmatter`,
    `// @md.purpose Primary domain entity compiled from TypeSpec SSOT`,
    `// @md.prose id=itemSummary labels="개요 요약|Item Summary" column="Item Summary" format=text required=true writable=true`,
    `// @md.connectivity identityUniqueness=workspace sectionRefPolicy=error resourcePathPolicy=warn proseLinkSync=off`,
    `@doc("Primary domain entity modeled in '${options.domainId}'")`,
    `model ${entityName} {`,
    `  // @md.field column="Entity ID" role=identity`,
    `  @doc("Immutable section entity identity (e.g. ${prefix}-01)")`,
    `  @pattern("^${prefix}-[A-Z0-9-]+$")`,
    `  id: string;`,
    '',
    `  // @md.field column="Title" role=category`,
    `  @doc("Concise human-readable title")`,
    `  @minLength(1)`,
    `  title: string;`,
    '',
    `  // @md.field column="Status" role=status writable=true`,
    `  @doc("Lifecycle status")`,
    `  status: ${pascal}Status;`,
    '',
    `  // @md.field column="Tags" role=category`,
    `  @doc("Searchable domain tags")`,
    `  tags?: string[];`,
    `}`,
    '',
    `// @md.recipe id=${relRecipeId} name="${pascal} Relation Recipe" version=1.0.0 frontmatter=${pascal}Frontmatter graphRole=root-observer`,
    `// @md.purpose Directed relationship binding referencing grounded ${entityName} entities`,
    `// @md.prose id=relationNotes labels="연결 근거|Relation Notes" column="Relation Notes" format=text required=true writable=true`,
    `// @md.connectivity identityUniqueness=workspace sectionRefPolicy=error resourcePathPolicy=warn proseLinkSync=off`,
    `@doc("Directed relationship binding referencing grounded ${entityName} entities")`,
    `model ${relationName} {`,
    `  // @md.field column="Link ID" role=identity`,
    `  @doc("Immutable relationship identity (e.g. REL-01)")`,
    `  @pattern("^REL-[A-Z0-9-]+$")`,
    `  id: string;`,
    '',
    `  // @md.field column="From ID" role=section-ref refKind=section targetSchemas=${itemRecipeId}`,
    `  @doc("Source ${entityName} identity (section-ref)")`,
    `  @pattern("^${prefix}-[A-Z0-9-]+$")`,
    `  fromId: string;`,
    '',
    `  // @md.field column="To ID" role=section-ref refKind=section targetSchemas=${itemRecipeId}`,
    `  @doc("Target ${entityName} identity (section-ref)")`,
    `  @pattern("^${prefix}-[A-Z0-9-]+$")`,
    `  toId: string;`,
    '',
    `  // @md.field column="Link Kind" role=category`,
    `  @doc("Semantic relationship classification")`,
    `  linkKind: ${pascal}LinkKind;`,
    '',
    `  // @md.field column="Status" role=status writable=true`,
    `  @doc("Lifecycle status")`,
    `  status: ${pascal}Status;`,
    `}`,
    '',
  ].join('\n')
}
