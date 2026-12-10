/**
 * Canonical Intermediate Representation (`authoring-tsp-ir/v1`) for the
 * 4-stage TypeSpec (`.tsp`) Authoring Spec Compiler.
 */

import { z } from 'zod'

export const AUTHORING_TSP_IR_FORMAT = 'authoring-tsp-ir/v1' as const

export type CompilerDiagnosticSeverity = 'error' | 'warning' | 'info'

export type CompilerDiagnosticCode =
  | 'TSP_IR_INVALID_PRAGMA_SYNTAX'
  | 'TSP_IR_DUPLICATE_RECIPE_ID'
  | 'TSP_IR_DUPLICATE_PROSE_SLOT'
  | 'TSP_IR_UNKNOWN_FRONTMATTER_MODEL'
  | 'TSP_IR_MISSING_IDENTITY_FIELD'
  | 'TSP_IR_UNKNOWN_REF_TARGET_RECIPE'
  | 'TSP_IR_AXIS_A_PROSE_SHADOW'
  | 'TSP_IR_INVALID_PATTERN_REGEX'
  | 'TSP_IR_GRAPH_CYCLE_WARNING'

export interface CompilerDiagnostic {
  readonly severity: CompilerDiagnosticSeverity
  readonly code: CompilerDiagnosticCode
  readonly message: string
  readonly filePath?: string
  readonly line?: number
  readonly modelName?: string
  readonly fieldName?: string
  readonly recipeId?: string
}

export interface IrSourceLocation {
  readonly filePath: string
  readonly line: number
  readonly offset: number
}

export type IrSemanticRole =
  | 'identity'
  | 'alias'
  | 'section-ref'
  | 'resource-path'
  | 'base-path'
  | 'metric'
  | 'category'
  | 'status'
  | 'none'

export type IrHeadingFormat = 'text' | 'lines' | 'bullets' | 'raw'

export interface IrGuardArtifactLike {
  readonly filePath: string
  readonly kind: string
  readonly content: string
}

export interface IrRefTarget {
  readonly kind: 'section' | 'resource' | 'external'
  readonly targetSchemas?: readonly string[] | undefined
  readonly allowAnchor?: boolean | undefined
}

export interface IrFieldSemanticMeta {
  readonly column?: string | undefined
  readonly role?: IrSemanticRole | undefined
  readonly writable?: boolean | undefined
  readonly required?: boolean | undefined
  readonly aggregation?: 'none' | 'sum' | 'avg' | 'count' | 'min' | 'max' | 'rate' | undefined
  readonly aliases?: readonly string[] | undefined
  readonly refTarget?: IrRefTarget | undefined
}

export interface IrFieldNode {
  readonly name: string
  readonly required: boolean
  readonly valueType: string
  readonly description?: string
  readonly enumValues?: readonly string[]
  readonly constValue?: string
  readonly pattern?: string
  readonly minLength?: number
  readonly maxLength?: number
  readonly min?: number
  readonly max?: number
  readonly refModel?: string
  readonly semantic?: IrFieldSemanticMeta
  readonly location?: IrSourceLocation
}

export interface IrAliasNode {
  readonly name: string
  readonly kind: 'string-union' | 'number-union' | 'boolean-union' | 'mixed-union' | 'primitive'
  readonly tsType: string
  readonly literals?: readonly (string | number | boolean)[]
  readonly doc?: string
}

export interface IrRecipePragmaHeader {
  readonly id: string
  readonly name?: string
  readonly version?: string
  readonly frontmatterModel?: string
  readonly graphRole?: 'entity' | 'root-observer'
  readonly purpose?: string
  readonly whenToUse?: string
  readonly canonicalId?: string
  readonly owner?: string
  readonly tags?: readonly string[]
  readonly discriminators?: readonly string[]
  readonly filePatterns?: readonly string[]
  readonly authoringGuidelines?: readonly string[]
}

export interface IrModelNode {
  readonly name: string
  readonly description?: string
  readonly fields: readonly IrFieldNode[]
  readonly location?: IrSourceLocation
  readonly recipePragma?: IrRecipePragmaHeader
}

export interface IrProseSlotNode {
  readonly id: string
  readonly labels: readonly string[]
  readonly column?: string
  readonly format: IrHeadingFormat
  readonly required: boolean
  readonly writable: boolean
  readonly description?: string
}

export interface IrRecipeConnectivity {
  readonly identityUniqueness?: 'off' | 'document' | 'per-facet' | 'workspace' | undefined
  readonly sectionRefPolicy?: 'off' | 'warn' | 'error' | undefined
  readonly resourcePathPolicy?: 'off' | 'warn' | 'error' | undefined
  readonly proseLinkSync?: 'off' | 'warn' | 'error' | undefined
}

export interface IrRecipeNode {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly purpose: string
  readonly version: string
  readonly sectionModel: string
  readonly frontmatterModel?: string
  readonly canonicalId?: string
  readonly whenToUse?: string
  readonly authoringGuidelines?: readonly string[]
  readonly tags?: readonly string[]
  readonly owner?: string
  readonly discriminators?: readonly string[]
  readonly filePatterns?: readonly string[]
  readonly graphRole: 'entity' | 'root-observer'
  readonly frontmatterFields: readonly IrFieldNode[]
  readonly sectionFields: readonly IrFieldNode[]
  readonly proseSlots: readonly IrProseSlotNode[]
  readonly connectivity?: IrRecipeConnectivity
  readonly source: 'pragma' | 'recipes-meta'
}

export interface IrRelationEdge {
  readonly fromRecipeId: string
  readonly fromModel: string
  readonly fieldPath: string
  readonly refKind: 'section' | 'resource' | 'external'
  readonly targetRecipeIds: readonly string[]
  readonly required: boolean
}

export interface IrDomainConfig {
  readonly id?: string
  readonly name?: string
  readonly version?: string
  readonly description?: string
  readonly purpose?: string
  readonly owner?: string
  readonly sourceLabel?: string
  readonly canonicalArtifacts?: string
  readonly registryFileName: string
  readonly defaultSchemaId?: string
  readonly consumerProfile: 'authoring' | 'lineage' | 'ops-sheets' | 'release-gate'
  readonly updatedAt: string
  readonly tags?: readonly string[]
}

export interface AuthoringSpecIr {
  readonly format: typeof AUTHORING_TSP_IR_FORMAT
  readonly entrypoint: string
  readonly sourceFiles: readonly string[]
  readonly sourceSeals: Readonly<Record<string, `b3:${string}`>>
  readonly irDigest: `b3:${string}`
  readonly domain: IrDomainConfig
  readonly aliases: readonly IrAliasNode[]
  readonly models: readonly IrModelNode[]
  readonly recipes: readonly IrRecipeNode[]
  readonly relations: readonly IrRelationEdge[]
  readonly rootObserverRecipes: readonly string[]
  readonly parseDiagnostics: readonly CompilerDiagnostic[]
}

export const CompilerDiagnosticZodSchema = z.object({
  severity: z.enum(['error', 'warning', 'info']),
  code: z.string().min(1),
  message: z.string().min(1),
  filePath: z.string().optional(),
  line: z.number().int().min(1).optional(),
  modelName: z.string().optional(),
  fieldName: z.string().optional(),
  recipeId: z.string().optional(),
})

export const AuthoringSpecIrZodSchema = z.object({
  format: z.literal(AUTHORING_TSP_IR_FORMAT),
  entrypoint: z.string().min(1),
  sourceFiles: z.array(z.string().min(1)),
  sourceSeals: z.record(z.string(), z.string()),
  irDigest: z.string().regex(/^b3:[0-9a-f]{64}$/),
  domain: z.object({
    id: z.string().optional(),
    name: z.string().optional(),
    version: z.string().optional(),
    description: z.string().optional(),
    purpose: z.string().optional(),
    owner: z.string().optional(),
    sourceLabel: z.string().optional(),
    canonicalArtifacts: z.string().optional(),
    registryFileName: z.string().min(1),
    defaultSchemaId: z.string().optional(),
    consumerProfile: z.enum(['authoring', 'lineage', 'ops-sheets', 'release-gate']),
    updatedAt: z.string().min(1),
    tags: z.array(z.string()).optional(),
  }),
  aliases: z.array(z.record(z.string(), z.unknown())),
  models: z.array(z.record(z.string(), z.unknown())),
  recipes: z.array(z.record(z.string(), z.unknown())),
  relations: z.array(z.record(z.string(), z.unknown())),
  rootObserverRecipes: z.array(z.string()),
  parseDiagnostics: z.array(CompilerDiagnosticZodSchema),
})
