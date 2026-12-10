/**
 * Deterministic `// @md.*` pragma lexer & parser anchored to TypeSpec AST byte offsets.
 * Zero `@typespec/compiler` warnings and zero JSON Schema `description` pollution.
 */

import type {
  CompilerDiagnostic,
  IrFieldSemanticMeta,
  IrHeadingFormat,
  IrProseSlotNode,
  IrRecipeConnectivity,
  IrRecipePragmaHeader,
  IrSemanticRole,
} from './ir.js'

export interface ParsedDomainPragma {
  readonly id?: string
  readonly name?: string
  readonly version?: string
  readonly description?: string
  readonly purpose?: string
  readonly owner?: string
  readonly sourceLabel?: string
  readonly canonicalArtifacts?: string
  readonly registryFileName?: string
  readonly defaultSchemaId?: string
  readonly consumerProfile?: 'authoring' | 'lineage' | 'ops-sheets' | 'release-gate'
  readonly updatedAt?: string
  readonly tags?: readonly string[]
}

export interface ParsedModelPragmas {
  readonly recipe?: IrRecipePragmaHeader
  readonly proseSlots: readonly IrProseSlotNode[]
  readonly connectivity?: IrRecipeConnectivity
  readonly diagnostics: readonly CompilerDiagnostic[]
}

export interface ParsedFieldPragmas {
  readonly semantic?: IrFieldSemanticMeta
  readonly diagnostics: readonly CompilerDiagnostic[]
}

const VALID_ROLES = new Set<IrSemanticRole>([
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

const VALID_HEADING_FORMATS = new Set<IrHeadingFormat>(['text', 'lines', 'bullets', 'raw'])
const VALID_CONSUMER_PROFILES = new Set(['authoring', 'lineage', 'ops-sheets', 'release-gate'])
const VALID_AGGREGATIONS = new Set(['none', 'sum', 'avg', 'count', 'min', 'max', 'rate'])

export function offsetToLineNumber(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, text.length))
  let line = 1
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1
    }
  }
  return line
}

function makeSyntaxError(
  message: string,
  filePath: string,
  line: number,
): CompilerDiagnostic {
  return {
    severity: 'error',
    code: 'TSP_IR_INVALID_PRAGMA_SYNTAX',
    message,
    filePath,
    line,
  }
}

/**
 * Parses space-separated `key=value` / `key="quoted value"` tokens from a pragma line.
 */
export function parsePragmaKeyValues(
  raw: string,
  filePath: string,
  line: number,
): { readonly values: Readonly<Record<string, string>>; readonly diagnostics: readonly CompilerDiagnostic[] } {
  const values: Record<string, string> = {}
  const diagnostics: CompilerDiagnostic[] = []
  let idx = 0
  const len = raw.length

  while (idx < len) {
    while (idx < len && /\s/.test(raw[idx]!)) idx += 1
    if (idx >= len) break

    const keyStart = idx
    while (idx < len && /[a-zA-Z0-9_.-]/.test(raw[idx]!)) idx += 1
    const key = raw.slice(keyStart, idx)
    if (!key || raw[idx] !== '=') {
      diagnostics.push(
        makeSyntaxError(
          `Expected 'key=value' token in pragma near '${raw.slice(keyStart, Math.min(len, keyStart + 24))}'.`,
          filePath,
          line,
        ),
      )
      break
    }
    idx += 1 // consume '='

    if (idx >= len) {
      values[key] = ''
      break
    }

    const quote = raw[idx]
    if (quote === '"' || quote === "'") {
      idx += 1
      let buf = ''
      let closed = false
      while (idx < len) {
        const ch = raw[idx]!
        if (ch === '\\' && idx + 1 < len) {
          buf += raw[idx + 1]!
          idx += 2
          continue
        }
        if (ch === quote) {
          closed = true
          idx += 1
          break
        }
        buf += ch
        idx += 1
      }
      if (!closed) {
        diagnostics.push(
          makeSyntaxError(`Unclosed string literal for key '${key}' in pragma.`, filePath, line),
        )
        break
      }
      values[key] = buf
    } else {
      const valStart = idx
      while (idx < len && !/\s/.test(raw[idx]!)) idx += 1
      values[key] = raw.slice(valStart, idx)
    }
  }

  return { values, diagnostics }
}

function parseBool(raw: string | undefined): boolean | undefined {
  if (raw === 'true') return true
  if (raw === 'false') return false
  return undefined
}

function parseList(raw: string | undefined, sep = ','): string[] | undefined {
  if (!raw) return undefined
  const items = raw
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean)
  return items.length > 0 ? items : undefined
}

interface RawDirectiveLine {
  readonly name: string
  readonly body: string
  readonly line: number
}

function collectContiguousLeadingCommentLines(
  sourceText: string,
  targetOffset: number,
): RawDirectiveLine[] {
  const before = sourceText.slice(0, Math.max(0, Math.min(targetOffset, sourceText.length)))
  const rawLines = before.replace(/\r\n?/g, '\n').split('\n')

  // Exclude trailing partial text on the declaration's own line if pos sits mid-line after indent
  const lastLineText = rawLines[rawLines.length - 1] ?? ''
  if (lastLineText.trim().length === 0 || !lastLineText.trimStart().startsWith('//')) {
    rawLines.pop()
  }

  const collected: RawDirectiveLine[] = []
  let inBlockComment = false

  for (let i = rawLines.length - 1; i >= 0; i -= 1) {
    const trimmed = rawLines[i]!.trim()
    if (!trimmed) {
      break
    }
    if (trimmed.endsWith('*/')) {
      inBlockComment = true
      if (trimmed.startsWith('/*')) {
        inBlockComment = false
      }
      continue
    }
    if (inBlockComment) {
      if (trimmed.startsWith('/*')) {
        inBlockComment = false
      }
      continue
    }
    if (trimmed.startsWith('//')) {
      const commentBody = trimmed.slice(2).trimStart()
      const mdMatch = /^@md\.([a-zA-Z0-9_-]+)(?:\s+(.*))?$/.exec(commentBody)
      if (mdMatch) {
        collected.unshift({
          name: mdMatch[1]!,
          body: (mdMatch[2] ?? '').trim(),
          line: i + 1,
        })
      }
      continue
    }
    break
  }

  return collected
}

/**
 * Extracts file-level `// @md.domain ...` pragmas anywhere in the leading header before the first declaration.
 */
export function extractFileDomainPragma(
  sourceText: string,
  filePath: string,
): { readonly domain?: ParsedDomainPragma; readonly diagnostics: readonly CompilerDiagnostic[] } {
  const diagnostics: CompilerDiagnostic[] = []
  const lines = sourceText.replace(/\r\n?/g, '\n').split('\n')
  let merged: ParsedDomainPragma | undefined

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) continue
    if (!trimmed.startsWith('//') && !trimmed.startsWith('import ')) {
      break
    }
    if (!trimmed.startsWith('//')) continue
    const commentBody = trimmed.slice(2).trimStart()
    const m = /^@md\.domain(?:\s+(.*))?$/.exec(commentBody)
    if (!m) continue

    const parsed = parsePragmaKeyValues((m[1] ?? '').trim(), filePath, i + 1)
    diagnostics.push(...parsed.diagnostics)
    const kv = parsed.values
    if (kv.consumerProfile && !VALID_CONSUMER_PROFILES.has(kv.consumerProfile)) {
      diagnostics.push(
        makeSyntaxError(
          `Invalid consumerProfile '${kv.consumerProfile}' in @md.domain (expected authoring|lineage|ops-sheets|release-gate).`,
          filePath,
          i + 1,
        ),
      )
    }

    const tags = parseList(kv.tags)
    merged = {
      ...(merged ?? {}),
      ...(kv.id ? { id: kv.id } : {}),
      ...(kv.name ? { name: kv.name } : {}),
      ...(kv.version ? { version: kv.version } : {}),
      ...(kv.description ? { description: kv.description } : {}),
      ...(kv.purpose ? { purpose: kv.purpose } : {}),
      ...(kv.owner ? { owner: kv.owner } : {}),
      ...(kv.sourceLabel ? { sourceLabel: kv.sourceLabel } : {}),
      ...(kv.canonicalArtifacts ? { canonicalArtifacts: kv.canonicalArtifacts } : {}),
      ...(kv.registryFileName ? { registryFileName: kv.registryFileName } : {}),
      ...(kv.defaultSchemaId ? { defaultSchemaId: kv.defaultSchemaId } : {}),
      ...(kv.consumerProfile && VALID_CONSUMER_PROFILES.has(kv.consumerProfile)
        ? {
            consumerProfile: kv.consumerProfile as
              | 'authoring'
              | 'lineage'
              | 'ops-sheets'
              | 'release-gate',
          }
        : {}),
      ...(kv.updatedAt ? { updatedAt: kv.updatedAt } : {}),
      ...(tags ? { tags } : {}),
    }
  }

  return {
    ...(merged ? { domain: merged } : {}),
    diagnostics,
  }
}

/**
 * Parses model-level `// @md.*` directives immediately preceding a TypeSpec `model` statement
 * (or placed between model decorators and the `model <Name>` keyword).
 */
export function extractModelPragmas(
  sourceText: string,
  modelPos: number,
  filePath: string,
  modelIdPos?: number,
): ParsedModelPragmas {
  const directives = [...collectContiguousLeadingCommentLines(sourceText, modelPos)]
  if (typeof modelIdPos === 'number' && modelIdPos > modelPos) {
    const headerSpan = sourceText.slice(modelPos, modelIdPos).replace(/\r\n?/g, '\n')
    const baseLine = offsetToLineNumber(sourceText, modelPos)
    const spanLines = headerSpan.split('\n')
    for (let i = 0; i < spanLines.length; i += 1) {
      const trimmed = spanLines[i]!.trim()
      if (!trimmed.startsWith('//')) continue
      const m = /^@md\.([a-zA-Z0-9_-]+)(?:\s+(.*))?$/.exec(trimmed.slice(2).trimStart())
      if (m) {
        directives.push({
          name: m[1]!,
          body: (m[2] ?? '').trim(),
          line: baseLine + i,
        })
      }
    }
  }
  const diagnostics: CompilerDiagnostic[] = []
  const proseSlots: IrProseSlotNode[] = []
  const guidelines: string[] = []

  let recipeBase: Partial<IrRecipePragmaHeader> | undefined
  let purpose: string | undefined
  let whenToUse: string | undefined
  let canonicalId: string | undefined
  let owner: string | undefined
  let tags: string[] | undefined
  let discriminators: string[] | undefined
  let filePatterns: string[] | undefined
  let connectivity: IrRecipeConnectivity | undefined

  for (const dir of directives) {
    if (dir.name === 'domain') {
      // File header @md.domain immediately preceding first model is handled separately at file level
      continue
    }

    if (dir.name === 'recipe') {
      const parsed = parsePragmaKeyValues(dir.body, filePath, dir.line)
      diagnostics.push(...parsed.diagnostics)
      const kv = parsed.values
      if (!kv.id) {
        diagnostics.push(makeSyntaxError('@md.recipe requires id=<recipe-id>.', filePath, dir.line))
        continue
      }
      if (kv.graphRole && kv.graphRole !== 'entity' && kv.graphRole !== 'root-observer') {
        diagnostics.push(
          makeSyntaxError(
            `Invalid graphRole '${kv.graphRole}' in @md.recipe (expected entity|root-observer).`,
            filePath,
            dir.line,
          ),
        )
      }
      recipeBase = {
        id: kv.id,
        ...(kv.name ? { name: kv.name } : {}),
        ...(kv.version ? { version: kv.version } : {}),
        ...(kv.frontmatter ? { frontmatterModel: kv.frontmatter } : {}),
        ...(kv.graphRole === 'entity' || kv.graphRole === 'root-observer'
          ? { graphRole: kv.graphRole }
          : {}),
      }
    } else if (dir.name === 'purpose') {
      purpose = dir.body
    } else if (dir.name === 'whenToUse') {
      whenToUse = dir.body
    } else if (dir.name === 'canonicalId') {
      canonicalId = dir.body
    } else if (dir.name === 'owner') {
      owner = dir.body
    } else if (dir.name === 'tags') {
      tags = parseList(dir.body)
    } else if (dir.name === 'discriminators') {
      discriminators = parseList(dir.body)
    } else if (dir.name === 'filePatterns') {
      filePatterns = parseList(dir.body)
    } else if (dir.name === 'guideline') {
      if (dir.body) guidelines.push(dir.body)
    } else if (dir.name === 'prose') {
      const parsed = parsePragmaKeyValues(dir.body, filePath, dir.line)
      diagnostics.push(...parsed.diagnostics)
      const kv = parsed.values
      const labels = parseList(kv.labels, '|')
      if (!kv.id || !labels || labels.length === 0) {
        diagnostics.push(
          makeSyntaxError(
            '@md.prose requires id=<slotId> and labels="Label 1|Label 2".',
            filePath,
            dir.line,
          ),
        )
        continue
      }
      const formatRaw = kv.format ?? 'text'
      if (!VALID_HEADING_FORMATS.has(formatRaw as IrHeadingFormat)) {
        diagnostics.push(
          makeSyntaxError(
            `Invalid format '${formatRaw}' in @md.prose (expected text|lines|bullets|raw).`,
            filePath,
            dir.line,
          ),
        )
      }
      proseSlots.push({
        id: kv.id,
        labels,
        ...(kv.column ? { column: kv.column } : {}),
        format: VALID_HEADING_FORMATS.has(formatRaw as IrHeadingFormat)
          ? (formatRaw as IrHeadingFormat)
          : 'text',
        required: parseBool(kv.required) ?? true,
        writable: parseBool(kv.writable) ?? true,
        ...(kv.description ? { description: kv.description } : {}),
      })
    } else if (dir.name === 'connectivity') {
      const parsed = parsePragmaKeyValues(dir.body, filePath, dir.line)
      diagnostics.push(...parsed.diagnostics)
      const kv = parsed.values
      connectivity = {
        ...(kv.identityUniqueness
          ? {
              identityUniqueness: kv.identityUniqueness as
                | 'off'
                | 'document'
                | 'per-facet'
                | 'workspace',
            }
          : {}),
        ...(kv.sectionRefPolicy
          ? { sectionRefPolicy: kv.sectionRefPolicy as 'off' | 'warn' | 'error' }
          : {}),
        ...(kv.resourcePathPolicy
          ? { resourcePathPolicy: kv.resourcePathPolicy as 'off' | 'warn' | 'error' }
          : {}),
        ...(kv.proseLinkSync
          ? { proseLinkSync: kv.proseLinkSync as 'off' | 'warn' | 'error' }
          : {}),
      }
    } else {
      diagnostics.push(
        makeSyntaxError(`Unknown model directive '@md.${dir.name}'.`, filePath, dir.line),
      )
    }
  }

  const recipe: IrRecipePragmaHeader | undefined = recipeBase?.id
    ? {
        id: recipeBase.id,
        ...(recipeBase.name ? { name: recipeBase.name } : {}),
        ...(recipeBase.version ? { version: recipeBase.version } : {}),
        ...(recipeBase.frontmatterModel ? { frontmatterModel: recipeBase.frontmatterModel } : {}),
        ...(recipeBase.graphRole ? { graphRole: recipeBase.graphRole } : {}),
        ...(purpose ? { purpose } : {}),
        ...(whenToUse ? { whenToUse } : {}),
        ...(canonicalId ? { canonicalId } : {}),
        ...(owner ? { owner } : {}),
        ...(tags ? { tags } : {}),
        ...(discriminators ? { discriminators } : {}),
        ...(filePatterns ? { filePatterns } : {}),
        ...(guidelines.length > 0 ? { authoringGuidelines: guidelines } : {}),
      }
    : undefined

  return {
    ...(recipe ? { recipe } : {}),
    proseSlots,
    ...(connectivity ? { connectivity } : {}),
    diagnostics,
  }
}

/**
 * Parses property-level `// @md.field ...` directives immediately preceding a TypeSpec model property
 * (either above decorators or between decorators and the property name).
 */
export function extractFieldPragmas(
  sourceText: string,
  propPos: number,
  filePath: string,
  propIdPos?: number,
): ParsedFieldPragmas {
  const directives = [...collectContiguousLeadingCommentLines(sourceText, propPos)]
  if (typeof propIdPos === 'number' && propIdPos > propPos) {
    const headerSpan = sourceText.slice(propPos, propIdPos).replace(/\r\n?/g, '\n')
    const baseLine = offsetToLineNumber(sourceText, propPos)
    const spanLines = headerSpan.split('\n')
    for (let i = 0; i < spanLines.length; i += 1) {
      const trimmed = spanLines[i]!.trim()
      if (!trimmed.startsWith('//')) continue
      const m = /^@md\.([a-zA-Z0-9_-]+)(?:\s+(.*))?$/.exec(trimmed.slice(2).trimStart())
      if (m) {
        directives.push({
          name: m[1]!,
          body: (m[2] ?? '').trim(),
          line: baseLine + i,
        })
      }
    }
  }
  const diagnostics: CompilerDiagnostic[] = []
  let semantic: IrFieldSemanticMeta | undefined

  for (const dir of directives) {
    if (dir.name !== 'field') {
      diagnostics.push(
        makeSyntaxError(
          `Expected '@md.field' on property, got '@md.${dir.name}'.`,
          filePath,
          dir.line,
        ),
      )
      continue
    }

    const parsed = parsePragmaKeyValues(dir.body, filePath, dir.line)
    diagnostics.push(...parsed.diagnostics)
    const kv = parsed.values

    if (kv.role && !VALID_ROLES.has(kv.role as IrSemanticRole)) {
      diagnostics.push(
        makeSyntaxError(`Invalid field role '${kv.role}' in @md.field.`, filePath, dir.line),
      )
    }
    if (kv.aggregation && !VALID_AGGREGATIONS.has(kv.aggregation)) {
      diagnostics.push(
        makeSyntaxError(
          `Invalid aggregation '${kv.aggregation}' in @md.field.`,
          filePath,
          dir.line,
        ),
      )
    }
    if (kv.refKind && kv.refKind !== 'section' && kv.refKind !== 'resource' && kv.refKind !== 'external') {
      diagnostics.push(
        makeSyntaxError(
          `Invalid refKind '${kv.refKind}' in @md.field (expected section|resource|external).`,
          filePath,
          dir.line,
        ),
      )
    }

    const writable = parseBool(kv.writable)
    const required = parseBool(kv.required)
    const allowAnchor = parseBool(kv.allowAnchor)
    const targetSchemas = parseList(kv.targetSchemas)
    const aliases = parseList(kv.aliases)

    const inferredKind =
      (kv.refKind as 'section' | 'resource' | 'external' | undefined) ??
      (kv.role === 'section-ref'
        ? 'section'
        : kv.role === 'resource-path'
          ? 'resource'
          : undefined)

    const refTarget =
      inferredKind !== undefined
        ? {
            kind: inferredKind,
            ...(targetSchemas ? { targetSchemas } : {}),
            ...(allowAnchor !== undefined ? { allowAnchor } : {}),
          }
        : undefined

    semantic = {
      ...(semantic ?? {}),
      ...(kv.column ? { column: kv.column } : {}),
      ...(kv.role && VALID_ROLES.has(kv.role as IrSemanticRole)
        ? { role: kv.role as IrSemanticRole }
        : {}),
      ...(writable !== undefined ? { writable } : {}),
      ...(required !== undefined ? { required } : {}),
      ...(kv.aggregation && VALID_AGGREGATIONS.has(kv.aggregation)
        ? {
            aggregation: kv.aggregation as
              | 'none'
              | 'sum'
              | 'avg'
              | 'count'
              | 'min'
              | 'max'
              | 'rate',
          }
        : {}),
      ...(aliases ? { aliases } : {}),
      ...(refTarget ? { refTarget } : {}),
    }
  }

  return {
    ...(semantic ? { semantic } : {}),
    diagnostics,
  }
}
