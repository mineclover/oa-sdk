/**
 * Stage 4 Target Emitters & Pluggable `TspEmitterRegistry`.
 * Generates Draft 2020-12 JSON Schemas, `.d.ts` types, Zero-Eval standalone guards,
 * `md-meta-schema-recipe/v1` + SHA-256 `registry.json`, `md-meta-domain-profile/v1`,
 * canonical IR JSON, and Mermaid relationship graphs — all sealed with BLAKE3.
 */

import { createHash } from 'node:crypto'
import { dirname, join, relative, resolve } from 'node:path'
import { computeFileTransferSeal } from '../hash-spec-v1.js'
import type { AuthoringSpecIr, IrFieldNode, IrGuardArtifactLike, IrRecipeNode } from './ir.js'

export type CompilerTargetId =
  | 'json-schema'
  | 'types-dts'
  | 'standalone-guards'
  | 'md-meta-recipes'
  | 'domain-profile'
  | 'ir-json'
  | 'mermaid-graph'

export interface TspEmittedArtifact {
  readonly kind:
    | 'json-schema'
    | 'types-dts'
    | 'guard-js'
    | 'guard-dts'
    | 'md-meta-recipe'
    | 'md-meta-registry'
    | 'domain-profile'
    | 'ir-json'
    | 'mermaid-graph'
    | 'custom'
  readonly targetId: string
  readonly filePath: string
  readonly bytes: number
  readonly sha256: string
  readonly transferSeal: `b3:${string}`
  readonly modelName?: string
  readonly recipeId?: string
  readonly content: string
}

export interface TspEmitterPathsOptions {
  readonly outDir: string
  readonly fileNamesByModel?: Readonly<Record<string, string>>
  readonly emitTypesPath?: string
  readonly emitGuardsDir?: string
  readonly emitProfilePath?: string
  readonly emitIrPath?: string
  readonly emitMermaidPath?: string
}

export interface TspEmitterContext {
  readonly ir: AuthoringSpecIr
  readonly jsonSchemas: Readonly<Record<string, Record<string, unknown>>>
  readonly typesDts?: string
  readonly guardArtifacts?: readonly IrGuardArtifactLike[]
  readonly options: TspEmitterPathsOptions
}

export interface TspTargetEmitter {
  readonly id: CompilerTargetId | (string & {})
  emit(ctx: TspEmitterContext): readonly TspEmittedArtifact[]
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export function createSealedEmittedArtifact(params: {
  readonly kind: TspEmittedArtifact['kind']
  readonly targetId: string
  readonly filePath: string
  readonly content: string
  readonly modelName?: string
  readonly recipeId?: string
}): TspEmittedArtifact {
  const normalized = params.content.endsWith('\n') ? params.content : `${params.content}\n`
  const buf = Buffer.from(normalized, 'utf8')
  return {
    kind: params.kind,
    targetId: params.targetId,
    filePath: resolve(params.filePath),
    bytes: buf.length,
    sha256: sha256Hex(buf),
    transferSeal: computeFileTransferSeal(buf),
    ...(params.modelName ? { modelName: params.modelName } : {}),
    ...(params.recipeId ? { recipeId: params.recipeId } : {}),
    content: normalized,
  }
}

function toColumnHeader(fieldPath: string): string {
  const leaf = fieldPath.split('.').pop() ?? fieldPath
  return leaf
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (m) => m.toUpperCase())
}

function fieldNodeToRecipeFieldJson(
  field: IrFieldNode,
  source: 'frontmatter' | 'section',
  modelName: string,
): Record<string, unknown> {
  const sem = field.semantic
  return {
    path: field.name,
    column: sem?.column ?? toColumnHeader(field.name),
    source,
    valueType: field.valueType,
    ...(field.required ? { required: true } : {}),
    ...(sem?.role ? { role: sem.role } : {}),
    ...(typeof sem?.writable === 'boolean' ? { writable: sem.writable } : {}),
    ...(field.enumValues ? { enumValues: [...field.enumValues] } : {}),
    ...(field.pattern ? { pattern: field.pattern } : {}),
    ...(field.min !== undefined ? { min: field.min } : {}),
    ...(field.max !== undefined ? { max: field.max } : {}),
    ...(sem?.aggregation ? { aggregation: sem.aggregation } : {}),
    ...(sem?.aliases ? { aliases: [...sem.aliases] } : {}),
    ...(sem?.refTarget ? { refTarget: sem.refTarget } : {}),
    description: field.description ?? `${modelName}.${field.name}`,
  }
}

function buildRecipeDocument(recipe: IrRecipeNode): Record<string, unknown> {
  const fmFields = recipe.frontmatterFields.map((f) =>
    fieldNodeToRecipeFieldJson(f, 'frontmatter', recipe.frontmatterModel ?? recipe.sectionModel),
  )
  const secFields = recipe.sectionFields.map((f) =>
    fieldNodeToRecipeFieldJson(f, 'section', recipe.sectionModel),
  )

  for (const slot of recipe.proseSlots) {
    if (!secFields.some((f) => f.path === slot.id)) {
      secFields.push({
        path: slot.id,
        column: slot.column ?? toColumnHeader(slot.id),
        source: 'section',
        valueType: slot.format === 'bullets' || slot.format === 'lines' ? 'string[]' : 'string',
        writable: slot.writable,
        ...(slot.description ? { description: slot.description } : {}),
      })
    }
  }

  return {
    schemaVersion: 'md-meta-schema-recipe/v1',
    id: recipe.id,
    name: recipe.name,
    description: recipe.description,
    purpose: recipe.purpose,
    version: recipe.version,
    ...(recipe.canonicalId ? { canonicalId: recipe.canonicalId } : {}),
    ...(recipe.whenToUse ? { whenToUse: recipe.whenToUse } : {}),
    ...(recipe.authoringGuidelines ? { authoringGuidelines: [...recipe.authoringGuidelines] } : {}),
    ...(recipe.tags ? { tags: [...recipe.tags] } : {}),
    ...(recipe.owner ? { owner: recipe.owner } : {}),
    ...(recipe.discriminators ? { discriminators: [...recipe.discriminators] } : {}),
    ...(recipe.filePatterns ? { filePatterns: [...recipe.filePatterns] } : {}),
    frontmatterFields: fmFields,
    sectionFields: secFields,
    ...(recipe.proseSlots.length > 0
      ? {
          proseSlots: recipe.proseSlots.map((s) => ({
            id: s.id,
            labels: [...s.labels],
            ...(s.column ? { column: s.column } : {}),
            format: s.format,
            required: s.required,
            writable: s.writable,
            ...(s.description ? { description: s.description } : {}),
          })),
        }
      : {}),
    ...(recipe.connectivity ? { connectivity: recipe.connectivity } : {}),
  }
}

export const jsonSchemaEmitter: TspTargetEmitter = {
  id: 'json-schema',
  emit(ctx) {
    const outDir = resolve(ctx.options.outDir)
    const artifacts: TspEmittedArtifact[] = []
    for (const modelName of Object.keys(ctx.jsonSchemas)) {
      const fileName = ctx.options.fileNamesByModel?.[modelName] ?? `${modelName}.schema.json`
      artifacts.push(
        createSealedEmittedArtifact({
          kind: 'json-schema',
          targetId: 'json-schema',
          filePath: join(outDir, fileName),
          content: JSON.stringify(ctx.jsonSchemas[modelName], null, 2),
          modelName,
        }),
      )
    }
    return artifacts
  },
}

export const typesDtsEmitter: TspTargetEmitter = {
  id: 'types-dts',
  emit(ctx) {
    if (!ctx.options.emitTypesPath || ctx.typesDts === undefined) return []
    return [
      createSealedEmittedArtifact({
        kind: 'types-dts',
        targetId: 'types-dts',
        filePath: resolve(ctx.options.emitTypesPath),
        content: ctx.typesDts,
      }),
    ]
  },
}

export const standaloneGuardsEmitter: TspTargetEmitter = {
  id: 'standalone-guards',
  emit(ctx) {
    if (!ctx.options.emitGuardsDir || !ctx.guardArtifacts) return []
    return ctx.guardArtifacts.map((art) =>
      createSealedEmittedArtifact({
        kind: art.kind === 'js' ? 'guard-js' : 'guard-dts',
        targetId: 'standalone-guards',
        filePath: resolve(art.filePath),
        content: art.content,
      }),
    )
  },
}

export const mdMetaRecipesEmitter: TspTargetEmitter = {
  id: 'md-meta-recipes',
  emit(ctx) {
    if (ctx.ir.recipes.length === 0) return []
    const outDir = resolve(ctx.options.outDir)
    const artifacts: TspEmittedArtifact[] = []
    const registryEntries: Record<string, unknown>[] = []

    for (const recipe of ctx.ir.recipes) {
      const fileName = `${recipe.id}.recipe.json`
      const doc = buildRecipeDocument(recipe)
      const artifact = createSealedEmittedArtifact({
        kind: 'md-meta-recipe',
        targetId: 'md-meta-recipes',
        filePath: join(outDir, fileName),
        content: JSON.stringify(doc, null, 2),
        modelName: recipe.sectionModel,
        recipeId: recipe.id,
      })
      artifacts.push(artifact)

      registryEntries.push({
        id: recipe.id,
        version: recipe.version,
        name: recipe.name,
        description: recipe.description,
        purpose: recipe.purpose,
        ...(recipe.whenToUse ? { whenToUse: recipe.whenToUse } : {}),
        ...(recipe.canonicalId ? { canonicalId: recipe.canonicalId } : {}),
        file: fileName,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
        ...(recipe.discriminators ? { discriminators: [...recipe.discriminators] } : {}),
        ...(recipe.filePatterns ? { filePatterns: [...recipe.filePatterns] } : {}),
        ...(recipe.tags ? { tags: [...recipe.tags] } : {}),
        ...(recipe.owner ? { owner: recipe.owner } : {}),
        updatedAt: ctx.ir.domain.updatedAt,
      })
    }

    const registryDoc: Record<string, unknown> = {
      format: 'md-meta-recipe-registry/v1',
      source: ctx.ir.domain.sourceLabel ?? outDir,
      description:
        ctx.ir.domain.description ??
        'TypeSpec (.tsp)-derived md-meta schema recipe registry sealed with SHA-256.',
      policy: {
        runtimeFetch: false,
        ...(ctx.ir.domain.canonicalArtifacts
          ? { canonicalArtifacts: ctx.ir.domain.canonicalArtifacts }
          : {}),
        conflictPolicy: 'override',
      },
      entries: registryEntries,
    }

    artifacts.push(
      createSealedEmittedArtifact({
        kind: 'md-meta-registry',
        targetId: 'md-meta-recipes',
        filePath: join(outDir, ctx.ir.domain.registryFileName),
        content: JSON.stringify(registryDoc, null, 2),
      }),
    )
    return artifacts
  },
}

export const domainProfileEmitter: TspTargetEmitter = {
  id: 'domain-profile',
  emit(ctx) {
    if (!ctx.options.emitProfilePath || ctx.ir.recipes.length === 0) return []
    const profilePath = resolve(ctx.options.emitProfilePath)
    const profileDir = dirname(profilePath)
    const schemasDir = resolve(ctx.options.outDir)
    const registryPath = join(schemasDir, ctx.ir.domain.registryFileName)
    let relSchemasDir = relative(profileDir, schemasDir).replace(/\\/g, '/')
    if (!relSchemasDir.startsWith('.')) relSchemasDir = `./${relSchemasDir}`
    let relRegistry = relative(profileDir, registryPath).replace(/\\/g, '/')
    if (!relRegistry.startsWith('.')) relRegistry = `./${relRegistry}`

    const collectHeadingsBySchema: Record<string, Record<string, unknown>> = {}
    for (const recipe of ctx.ir.recipes) {
      if (recipe.proseSlots.length === 0) continue
      const slotsObj: Record<string, unknown> = {}
      for (const slot of recipe.proseSlots) {
        slotsObj[slot.id] = {
          labels: [...slot.labels],
          to: slot.id,
          format: slot.format,
          required: slot.required,
          writable: slot.writable,
          ...(slot.column ? { column: slot.column } : {}),
        }
      }
      collectHeadingsBySchema[recipe.id] = slotsObj
    }

    const domainId = ctx.ir.domain.id ?? ctx.ir.recipes[0]!.id
    const profileDoc: Record<string, unknown> = {
      format: 'md-meta-domain-profile/v1',
      id: domainId,
      name: ctx.ir.domain.name ?? `${domainId} Domain Profile`,
      version: ctx.ir.domain.version ?? '1.0.0',
      description:
        ctx.ir.domain.description ??
        `TypeSpec (.tsp) SSOT-compiled md-meta domain profile for ${domainId}.`,
      purpose:
        ctx.ir.domain.purpose ??
        `${domainId} 도메인 레시피와 산문 헤딩 수집, 미싱링크 및 참조 무결성 정책을 정의합니다.`,
      ...(ctx.ir.domain.owner ? { owner: ctx.ir.domain.owner } : {}),
      ...(ctx.ir.domain.tags ? { tags: [...ctx.ir.domain.tags] } : {}),
      schemas: {
        schemasDir: relSchemasDir,
        registry: relRegistry,
        ...(ctx.ir.domain.defaultSchemaId ? { defaultSchemaId: ctx.ir.domain.defaultSchemaId } : {}),
        includeBuiltIns: false,
      },
      headingDefaults: {
        subheadings: 'exclude',
        stripQuotes: true,
        format: 'text',
        collectHeadingsBySchema,
      },
      checks: {
        consumerProfile: ctx.ir.domain.consumerProfile,
        strict: true,
      },
      projections: [
        {
          id: `${domainId}-graph-ir`,
          name: `Compiled Read-Only ${domainId} Graph IR`,
          kind: 'json-ir',
          direction: 'read-only',
          writableSlotsAllowed: false,
          schemaIds: ctx.ir.recipes.map((r) => r.id),
          description: 'Read-only normalized entity and relationship graph IR.',
        },
      ],
    }

    return [
      createSealedEmittedArtifact({
        kind: 'domain-profile',
        targetId: 'domain-profile',
        filePath: profilePath,
        content: JSON.stringify(profileDoc, null, 2),
      }),
    ]
  },
}

export const irJsonEmitter: TspTargetEmitter = {
  id: 'ir-json',
  emit(ctx) {
    if (!ctx.options.emitIrPath) return []
    return [
      createSealedEmittedArtifact({
        kind: 'ir-json',
        targetId: 'ir-json',
        filePath: resolve(ctx.options.emitIrPath),
        content: JSON.stringify(ctx.ir, null, 2),
      }),
    ]
  },
}

/**
 * Renders a deterministic Mermaid `flowchart LR` diagram from `AuthoringSpecIr`.
 */
export function renderMermaidFromIr(ir: AuthoringSpecIr): string {
  const lines: string[] = ['flowchart LR']

  const sanitizeId = (id: string) => id.replace(/[^a-zA-Z0-9_]/g, '_')

  for (const recipe of ir.recipes) {
    const nodeId = sanitizeId(recipe.id)
    const idField = recipe.sectionFields.find((f) => f.semantic?.role === 'identity')
    const proseNames = recipe.proseSlots.map((p) => p.id).join(', ')
    const roleTag = recipe.graphRole === 'root-observer' ? ' [root-observer]' : ''
    const details = [
      `${recipe.id} (${recipe.sectionModel})${roleTag}`,
      idField ? `id: ${idField.pattern ?? idField.name}` : '',
      proseNames ? `prose: ${proseNames}` : '',
    ]
      .filter(Boolean)
      .join(' | ')
    lines.push(`  ${nodeId}["${details.replace(/"/g, "'")}"]`)
  }

  for (const rel of ir.relations) {
    const src = sanitizeId(rel.fromRecipeId)
    for (const tgt of rel.targetRecipeIds) {
      lines.push(`  ${src} -->|"${rel.fieldPath} (${rel.refKind})"| ${sanitizeId(tgt)}`)
    }
  }

  return `${lines.join('\n')}\n`
}

export const mermaidGraphEmitter: TspTargetEmitter = {
  id: 'mermaid-graph',
  emit(ctx) {
    if (!ctx.options.emitMermaidPath) return []
    return [
      createSealedEmittedArtifact({
        kind: 'mermaid-graph',
        targetId: 'mermaid-graph',
        filePath: resolve(ctx.options.emitMermaidPath),
        content: renderMermaidFromIr(ctx.ir),
      }),
    ]
  },
}

export class TspEmitterRegistry {
  private readonly emitters = new Map<string, TspTargetEmitter>()

  register(emitter: TspTargetEmitter): this {
    this.emitters.set(emitter.id, emitter)
    return this
  }

  has(id: string): boolean {
    return this.emitters.has(id)
  }

  get(id: string): TspTargetEmitter | undefined {
    return this.emitters.get(id)
  }

  list(): readonly TspTargetEmitter[] {
    return Array.from(this.emitters.values())
  }

  emitSelected(targetIds: readonly string[], ctx: TspEmitterContext): readonly TspEmittedArtifact[] {
    const out: TspEmittedArtifact[] = []
    for (const targetId of targetIds) {
      const emitter = this.emitters.get(targetId)
      if (!emitter) {
        throw new Error(`Unknown TypeSpec target emitter '${targetId}'.`)
      }
      out.push(...emitter.emit(ctx))
    }
    return out
  }
}

export function createDefaultTspEmitterRegistry(): TspEmitterRegistry {
  return new TspEmitterRegistry()
    .register(jsonSchemaEmitter)
    .register(typesDtsEmitter)
    .register(standaloneGuardsEmitter)
    .register(mdMetaRecipesEmitter)
    .register(domainProfileEmitter)
    .register(irJsonEmitter)
    .register(mermaidGraphEmitter)
}
