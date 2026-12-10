/**
 * T-06: Dynamic `agent-catalog` `md-meta` -> Mastra `Agent` / `Workspace` / `Skills` / `AgentController`
 * Loader and `mastra-local` `AgentDelegationBridge`.
 *
 * Plane 1 (static declarations in `agent-catalog/docs/*.md`) is loaded dynamically via async
 * `spec-platform meta query --json` with zero hardcoded agent/skill/workflow metadata.
 * Plane 3 (Mastra `Agent`, `Workspace`, `LocalFilesystem`, `WorkspaceSkills`, `AgentController`,
 * `PermissionRules`) enforces `workspacePolicy` at the execution boundary.
 * Plane 4 (deterministic JSON Schema + validation gates) enforces `completed !== validationPassed`.
 *
 * Guardrails:
 *   - Zero LangChain imports; routes models strictly through `@oa-sdk/authoring-kit/routing` (`./model-routing.js`).
 *   - Never writes live session state (`idle`/`running`/`requires_action`), `messageId`/`toolCallId`,
 *     or Signal queues back into `md-meta` Markdown files.
 *   - Uses async `execFileAsync` (`promisify(execFile)`) to avoid Node event-loop deadlocks.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Agent } from '@mastra/core/agent'
import {
  AgentController,
  type PermissionPolicy,
  type PermissionRules,
  type Session,
  type ToolCategory,
} from '@mastra/core/agent-controller'
import type { MastraModelConfig } from '@mastra/core/llm'
import type { MastraCompositeStore } from '@mastra/core/storage'
import { InMemoryStore } from '@mastra/core/storage'
import type { ToolsInput } from '@mastra/core/agent'
import {
  LocalFilesystem,
  WORKSPACE_TOOLS,
  Workspace,
  type SkillSource,
  type SkillSourceEntry,
  type SkillSourceStat,
  type WorkspaceToolsConfig,
} from '@mastra/core/workspace'
import { z } from 'zod'
import { resolveModelLadder } from './model-routing.js'
import { getPlatformCliPath } from './recipe-studio.js'
import {
  assertSafeArtifactIsolationPath,
  type AcpForegroundState,
  type AgentDelegateProtocol,
  type AgentDelegationBridge,
  type AgentDelegationRequest,
  type AgentDelegationResult,
  type AgentSessionMode,
  type AgentWorkspacePolicy,
} from './transport-executors.js'
import { AGENT_CATALOG_DIR } from './workspace-registry.js'

const execFileAsync = promisify(execFile)

// ============================================================================
// Catalog Domain Types (aligned with examples/authoring-oa-sdk/agent-catalog/tsp/agent-catalog.tsp)
// ============================================================================

export type CatalogStatus = 'draft' | 'review' | 'active' | 'deprecated'
export type AgentRuntimeKind = 'mastra-local' | 'acp-v2-external' | 'hybrid'
export type AgentModelTier = 'cost-first' | 'balanced' | 'high-quality'
export type WorkflowExecutionKind = 'mastra-workflow' | 'procedure-dag' | 'controller-session'
export type ApprovalPolicy = 'auto' | 'hitl' | 'permission-bridge'
export type McpTransportKind = 'streamable-http' | 'stdio'

export interface JsonSchemaObject {
  readonly $schema?: string
  readonly $id?: string
  readonly title?: string
  readonly description?: string
  readonly type?: string | readonly string[]
  readonly required?: readonly string[]
  readonly properties?: Readonly<Record<string, JsonSchemaObject>>
  readonly patternProperties?: Readonly<Record<string, JsonSchemaObject>>
  readonly additionalProperties?: boolean | JsonSchemaObject
  readonly minProperties?: number
  readonly maxProperties?: number
  readonly items?: JsonSchemaObject | readonly JsonSchemaObject[]
  readonly prefixItems?: readonly JsonSchemaObject[]
  readonly minItems?: number
  readonly maxItems?: number
  readonly uniqueItems?: boolean
  readonly minLength?: number
  readonly maxLength?: number
  readonly pattern?: string
  readonly minimum?: number
  readonly maximum?: number
  readonly exclusiveMinimum?: number
  readonly exclusiveMaximum?: number
  readonly multipleOf?: number
  readonly enum?: readonly unknown[]
  readonly const?: unknown
  readonly allOf?: readonly JsonSchemaObject[]
  readonly anyOf?: readonly JsonSchemaObject[]
  readonly oneOf?: readonly JsonSchemaObject[]
  readonly not?: JsonSchemaObject
  readonly $ref?: string
  readonly $defs?: Readonly<Record<string, JsonSchemaObject>>
  readonly definitions?: Readonly<Record<string, JsonSchemaObject>>
  readonly [key: string]: unknown
}

export interface ResolvedJsonSchemaRef {
  readonly declaredPath: string
  readonly resolvedPath: string
  readonly schemaId?: string
  readonly title?: string
  readonly schema: JsonSchemaObject
}

export interface CatalogRecordProvenance {
  readonly recordKey: string
  readonly filePath: string
  readonly recordDigest?: string
  readonly catalogScope: string
  readonly owner: string
}

export interface CatalogSkillRecord extends CatalogRecordProvenance {
  readonly recipeId: 'skill-spec'
  readonly id: string
  readonly name: string
  readonly domain: string
  readonly version: string
  readonly status: CatalogStatus
  readonly requiredTools: readonly string[]
  /** Axis A heading prose collected from `#### 수행 방법` / `#### Execution Method`. */
  readonly methodProse: string
  /** Axis A bullet checklist collected from `#### 검증 기준` / `#### Verification Checklist`. */
  readonly verificationProse: readonly string[]
}

export interface CatalogWorkflowContractRecord extends CatalogRecordProvenance {
  readonly recipeId: 'workflow-contract'
  readonly id: string
  readonly name: string
  readonly status: CatalogStatus
  readonly executionKind: WorkflowExecutionKind
  readonly blueprintPath: string
  readonly resolvedBlueprintPath: string
  readonly approvalPolicy: ApprovalPolicy
  readonly featuredMcpTool?: string
  readonly validationGates: readonly string[]
  /** Axis A heading prose collected from `#### 절차 요약` / `#### Procedure Summary`. */
  readonly procedureSummary: string
  /**
   * Input JSON Schema contract resolved from workflow metadata or its owning agent-profile.
   */
  readonly inputSchemaRef?: ResolvedJsonSchemaRef
  /**
   * Output JSON Schema contract (`review-result.schema.json` etc.) resolved from workflow metadata
   * or its owning agent-profile.
   */
  readonly outputSchemaRef?: ResolvedJsonSchemaRef
}

export interface CatalogAgentProfileRecord extends CatalogRecordProvenance {
  readonly recipeId: 'agent-profile'
  readonly id: string
  readonly name: string
  readonly role: string
  readonly status: CatalogStatus
  readonly runtimeKind: AgentRuntimeKind
  readonly sessionMode: AgentSessionMode
  readonly modelTier: AgentModelTier
  readonly workspacePolicy: AgentWorkspacePolicy
  readonly skills: readonly string[]
  readonly workflows: readonly string[]
  readonly subagents: readonly string[]
  readonly tools: readonly string[]
  readonly mcpServers: readonly string[]
  readonly inputSchemaPath: string
  readonly outputSchemaPath: string
  readonly inputSchemaRef: ResolvedJsonSchemaRef
  readonly outputSchemaRef: ResolvedJsonSchemaRef
  readonly validationGates: readonly string[]
  /** Axis A heading prose collected from `#### 역할 및 판단 기준`. */
  readonly instructionsProse: string
  /** Axis A bullets collected from `#### 금지 경계 및 승인 정책`. */
  readonly policyNotes: readonly string[]
}

export interface CatalogServiceExposureRecord extends CatalogRecordProvenance {
  readonly recipeId: 'service-exposure'
  readonly id: string
  readonly name: string
  readonly status: CatalogStatus
  readonly targetAgent: string
  readonly targetWorkflows: readonly string[]
  readonly acpEnabled: boolean
  readonly acpProtocolVersion: string
  readonly acpCapabilities: readonly string[]
  readonly mcpEnabled: boolean
  readonly mcpTransport: McpTransportKind
  readonly mcpExposedTools: readonly string[]
  readonly permissionBridgeMode: ApprovalPolicy
  /** Axis A heading prose collected from `#### 노출 및 매핑 규약`. */
  readonly exposureNotes: string
}

export interface LoadedAgentCatalog {
  readonly catalogDir: string
  readonly docsDir: string
  readonly profilePath: string
  readonly loadedAt: string
  readonly totalRecords: number
  readonly skills: readonly CatalogSkillRecord[]
  readonly workflows: readonly CatalogWorkflowContractRecord[]
  readonly agents: readonly CatalogAgentProfileRecord[]
  readonly exposures: readonly CatalogServiceExposureRecord[]
  readonly skillsById: ReadonlyMap<string, CatalogSkillRecord>
  readonly workflowsById: ReadonlyMap<string, CatalogWorkflowContractRecord>
  readonly agentsById: ReadonlyMap<string, CatalogAgentProfileRecord>
  readonly exposuresById: ReadonlyMap<string, CatalogServiceExposureRecord>
}

export interface LoadAgentCatalogOptions {
  readonly catalogDir?: string
  readonly docsSubdir?: string
  readonly profileRelPath?: string
  readonly platformCliPath?: string
  readonly timeoutMs?: number
}

// ============================================================================
// Deterministic JSON Schema (Draft 2020-12 / Draft-07) Validator
// ============================================================================

export interface JsonSchemaValidationResult {
  readonly valid: boolean
  readonly diagnostics: readonly string[]
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aKeys = Object.keys(a as Record<string, unknown>)
    const bKeys = Object.keys(b as Record<string, unknown>)
    if (aKeys.length !== bKeys.length) return false
    for (const key of aKeys) {
      if (
        !Object.prototype.hasOwnProperty.call(b, key) ||
        !deepEqualJson(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
        )
      ) {
        return false
      }
    }
    return true
  }
  return false
}

function resolveInternalJsonPointer(
  rootSchema: JsonSchemaObject,
  ref: string,
): JsonSchemaObject | undefined {
  if (!ref.startsWith('#/')) return undefined
  const segments = ref
    .slice(2)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
  let current: unknown = rootSchema
  for (const seg of segments) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[seg]
  }
  return current !== null && typeof current === 'object'
    ? (current as JsonSchemaObject)
    : undefined
}

function matchesJsonType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case 'null':
      return value === null
    case 'boolean':
      return typeof value === 'boolean'
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'array':
      return Array.isArray(value)
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    default:
      return true
  }
}

function validateJsonSchemaNode(
  rootSchema: JsonSchemaObject,
  schema: JsonSchemaObject,
  value: unknown,
  path: string,
  diagnostics: string[],
  activeRefs: ReadonlySet<string> = new Set(),
  depth = 0,
): void {
  if (depth > 64) {
    diagnostics.push(`${path}: JSON Schema validation exceeded maximum recursion depth`)
    return
  }
  if (schema.$ref) {
    const refKey = `${path}::${schema.$ref}`
    if (activeRefs.has(refKey)) {
      return
    }
    const resolved = resolveInternalJsonPointer(rootSchema, schema.$ref)
    if (!resolved) {
      diagnostics.push(`${path}: unresolved JSON Schema $ref '${schema.$ref}'`)
      return
    }
    const nextRefs = new Set(activeRefs)
    nextRefs.add(refKey)
    validateJsonSchemaNode(rootSchema, resolved, value, path, diagnostics, nextRefs, depth + 1)
  }

  if (schema.const !== undefined && !deepEqualJson(value, schema.const)) {
    diagnostics.push(`${path}: expected constant ${JSON.stringify(schema.const)}`)
  }

  if (schema.enum && !schema.enum.some((candidate) => deepEqualJson(value, candidate))) {
    diagnostics.push(
      `${path}: value ${JSON.stringify(value)} is not in enum ${JSON.stringify(schema.enum)}`,
    )
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type]
    const matchesAny = allowedTypes.some((t) => matchesJsonType(value, t))
    if (!matchesAny) {
      const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
      diagnostics.push(`${path}: expected type ${allowedTypes.join('|')}, got ${actual}`)
      return
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      diagnostics.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`)
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      diagnostics.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`)
    }
    if (typeof schema.pattern === 'string') {
      const regex = new RegExp(schema.pattern)
      if (!regex.test(value)) {
        diagnostics.push(`${path}: string does not match pattern /${schema.pattern}/`)
      }
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      diagnostics.push(`${path}: value ${value} < minimum ${schema.minimum}`)
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      diagnostics.push(`${path}: value ${value} > maximum ${schema.maximum}`)
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      diagnostics.push(`${path}: value ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}`)
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      diagnostics.push(`${path}: value ${value} >= exclusiveMaximum ${schema.exclusiveMaximum}`)
    }
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) {
      const ratio = value / schema.multipleOf
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) {
        diagnostics.push(`${path}: value ${value} is not a multiple of ${schema.multipleOf}`)
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      diagnostics.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`)
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      diagnostics.push(`${path}: array length ${value.length} > maxItems ${schema.maxItems}`)
    }
    if (schema.uniqueItems) {
      for (let i = 0; i < value.length; i += 1) {
        for (let j = i + 1; j < value.length; j += 1) {
          if (deepEqualJson(value[i], value[j])) {
            diagnostics.push(`${path}: duplicate item at indices ${i} and ${j}`)
            break
          }
        }
      }
    }
    if (Array.isArray(schema.prefixItems)) {
      for (let i = 0; i < Math.min(value.length, schema.prefixItems.length); i += 1) {
        validateJsonSchemaNode(
          rootSchema,
          schema.prefixItems[i]!,
          value[i],
          `${path}[${i}]`,
          diagnostics,
          activeRefs,
          depth + 1,
        )
      }
    }
    if (schema.items && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as JsonSchemaObject
      const startIndex = Array.isArray(schema.prefixItems) ? schema.prefixItems.length : 0
      for (let i = startIndex; i < value.length; i += 1) {
        validateJsonSchemaNode(
          rootSchema,
          itemSchema,
          value[i],
          `${path}[${i}]`,
          diagnostics,
          activeRefs,
          depth + 1,
        )
      }
    } else if (Array.isArray(schema.items)) {
      for (let i = 0; i < Math.min(value.length, schema.items.length); i += 1) {
        validateJsonSchemaNode(
          rootSchema,
          schema.items[i]!,
          value[i],
          `${path}[${i}]`,
          diagnostics,
          activeRefs,
          depth + 1,
        )
      }
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj)
    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) {
      diagnostics.push(`${path}: property count ${keys.length} < minProperties ${schema.minProperties}`)
    }
    if (typeof schema.maxProperties === 'number' && keys.length > schema.maxProperties) {
      diagnostics.push(`${path}: property count ${keys.length} > maxProperties ${schema.maxProperties}`)
    }

    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(obj, reqKey) || obj[reqKey] === undefined) {
          diagnostics.push(`${path}.${reqKey}: missing required property`)
        }
      }
    }

    const declaredProps = schema.properties ?? {}
    const patternEntries = Object.entries(schema.patternProperties ?? {}).map(
      ([pat, subSchema]) => [new RegExp(pat), subSchema] as const,
    )

    for (const key of keys) {
      const propPath = `${path}.${key}`
      let matched = false
      if (Object.prototype.hasOwnProperty.call(declaredProps, key)) {
        matched = true
        validateJsonSchemaNode(
          rootSchema,
          declaredProps[key]!,
          obj[key],
          propPath,
          diagnostics,
          activeRefs,
          depth + 1,
        )
      }
      for (const [regex, subSchema] of patternEntries) {
        if (regex.test(key)) {
          matched = true
          validateJsonSchemaNode(
            rootSchema,
            subSchema,
            obj[key],
            propPath,
            diagnostics,
            activeRefs,
            depth + 1,
          )
        }
      }
      if (!matched && schema.additionalProperties !== undefined) {
        if (schema.additionalProperties === false) {
          diagnostics.push(`${propPath}: unexpected additional property '${key}'`)
        } else if (typeof schema.additionalProperties === 'object') {
          validateJsonSchemaNode(
            rootSchema,
            schema.additionalProperties,
            obj[key],
            propPath,
            diagnostics,
            activeRefs,
            depth + 1,
          )
        }
      }
    }
  }

  if (schema.allOf) {
    for (const sub of schema.allOf) {
      validateJsonSchemaNode(rootSchema, sub, value, path, diagnostics, activeRefs, depth + 1)
    }
  }
  if (schema.anyOf) {
    const anyPassed = schema.anyOf.some((sub) => {
      const subDiag: string[] = []
      validateJsonSchemaNode(rootSchema, sub, value, path, subDiag, activeRefs, depth + 1)
      return subDiag.length === 0
    })
    if (!anyPassed) {
      diagnostics.push(`${path}: value did not match any branch of anyOf`)
    }
  }
  if (schema.oneOf) {
    let matches = 0
    for (const sub of schema.oneOf) {
      const subDiag: string[] = []
      validateJsonSchemaNode(rootSchema, sub, value, path, subDiag, activeRefs, depth + 1)
      if (subDiag.length === 0) matches += 1
    }
    if (matches !== 1) {
      diagnostics.push(`${path}: expected exactly 1 oneOf match, got ${matches}`)
    }
  }
  if (schema.not) {
    const notDiag: string[] = []
    validateJsonSchemaNode(rootSchema, schema.not, value, path, notDiag, activeRefs, depth + 1)
    if (notDiag.length === 0) {
      diagnostics.push(`${path}: value must not match 'not' schema`)
    }
  }
}

/**
 * Validates any JSON value against a Draft 2020-12 / Draft-07 JSON Schema object.
 */
export function validateJsonSchema(
  schema: JsonSchemaObject,
  value: unknown,
): JsonSchemaValidationResult {
  const diagnostics: string[] = []
  validateJsonSchemaNode(schema, schema, value, '$', diagnostics)
  return {
    valid: diagnostics.length === 0,
    diagnostics,
  }
}

export function loadJsonSchemaRef(
  declaredPath: string,
  baseFileDir: string,
): ResolvedJsonSchemaRef {
  const resolvedPath = resolve(baseFileDir, declaredPath)
  if (!existsSync(resolvedPath)) {
    throw new Error(
      `Referenced JSON Schema not found: declared='${declaredPath}' resolved='${resolvedPath}'`,
    )
  }
  const parsed = JSON.parse(readFileSync(resolvedPath, 'utf8')) as JsonSchemaObject
  return {
    declaredPath,
    resolvedPath,
    ...(typeof parsed.$id === 'string' ? { schemaId: parsed.$id } : {}),
    ...(typeof parsed.title === 'string' ? { title: parsed.title } : {}),
    schema: parsed,
  }
}

// ============================================================================
// Async `spec-platform meta query --json` Loader
// ============================================================================

interface RawMetaQueryRecord {
  readonly recordKey?: string
  readonly filePath?: string
  readonly recordDigest?: string
  readonly recipeId?: string
  readonly identity?: string
  readonly data?: Record<string, unknown>
}

interface RawMetaQueryOutput {
  readonly schemaVersion?: string
  readonly totalRecords?: number
  readonly matchedRecords?: number
  readonly records?: readonly RawMetaQueryRecord[]
  readonly diagnostics?: readonly unknown[]
}

function asNonEmptyString(value: unknown, field: string, ctx: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid md-meta catalog field '${field}' in ${ctx}: expected non-empty string`)
  }
  return value.trim()
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim())
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function parseCatalogStatus(value: unknown, ctx: string): CatalogStatus {
  const raw = asNonEmptyString(value, 'status', ctx)
  if (raw === 'draft' || raw === 'review' || raw === 'active' || raw === 'deprecated') {
    return raw
  }
  throw new Error(`Unsupported catalog status '${raw}' in ${ctx}`)
}

function parseWorkspacePolicy(value: unknown, ctx: string): AgentWorkspacePolicy {
  const raw = asNonEmptyString(value, 'workspacePolicy', ctx)
  if (raw === 'read-only' || raw === 'isolated-write' || raw === 'workspace-write') {
    return raw
  }
  throw new Error(`Unsupported workspacePolicy '${raw}' in ${ctx}`)
}

function parseSessionMode(value: unknown, ctx: string): AgentSessionMode {
  const raw = asNonEmptyString(value, 'sessionMode', ctx)
  if (raw === 'ephemeral' || raw === 'persistent') return raw
  throw new Error(`Unsupported sessionMode '${raw}' in ${ctx}`)
}

function parseRuntimeKind(value: unknown, ctx: string): AgentRuntimeKind {
  const raw = asNonEmptyString(value, 'runtimeKind', ctx)
  if (raw === 'mastra-local' || raw === 'acp-v2-external' || raw === 'hybrid') return raw
  throw new Error(`Unsupported runtimeKind '${raw}' in ${ctx}`)
}

function parseModelTier(value: unknown, ctx: string): AgentModelTier {
  const raw = asNonEmptyString(value, 'modelTier', ctx)
  if (raw === 'cost-first' || raw === 'balanced' || raw === 'high-quality') return raw
  throw new Error(`Unsupported modelTier '${raw}' in ${ctx}`)
}

function parseWorkflowExecutionKind(value: unknown, ctx: string): WorkflowExecutionKind {
  const raw = asNonEmptyString(value, 'executionKind', ctx)
  if (raw === 'mastra-workflow' || raw === 'procedure-dag' || raw === 'controller-session') {
    return raw
  }
  throw new Error(`Unsupported executionKind '${raw}' in ${ctx}`)
}

function parseApprovalPolicy(value: unknown, ctx: string): ApprovalPolicy {
  const raw = asNonEmptyString(value, 'approvalPolicy', ctx)
  if (raw === 'auto' || raw === 'hitl' || raw === 'permission-bridge') return raw
  throw new Error(`Unsupported approvalPolicy '${raw}' in ${ctx}`)
}

function parseMcpTransport(value: unknown, ctx: string): McpTransportKind {
  const raw = asNonEmptyString(value, 'mcpTransport', ctx)
  if (raw === 'streamable-http' || raw === 'stdio') return raw
  throw new Error(`Unsupported mcpTransport '${raw}' in ${ctx}`)
}

/**
 * Dynamically queries `agent-catalog` using async `spec-platform meta query --json`
 * and materializes typed `skill-spec`, `workflow-contract`, `agent-profile`, and `service-exposure`
 * records together with Axis A prose fields and resolved JSON Schema / ProcedureBlueprint refs.
 */
export async function loadAgentCatalog(
  options: LoadAgentCatalogOptions = {},
): Promise<LoadedAgentCatalog> {
  const catalogDir = resolve(options.catalogDir ?? AGENT_CATALOG_DIR)
  const docsDir = resolve(catalogDir, options.docsSubdir ?? 'docs')
  const profilePath = resolve(catalogDir, options.profileRelPath ?? 'config/profile.json')
  const cliPath = options.platformCliPath ? resolve(options.platformCliPath) : getPlatformCliPath()

  if (!existsSync(docsDir)) {
    throw new Error(`Agent catalog docs directory not found: ${docsDir}`)
  }
  if (!existsSync(profilePath)) {
    throw new Error(`Agent catalog domain profile not found: ${profilePath}`)
  }
  if (!existsSync(cliPath)) {
    throw new Error(`spec-platform CLI entrypoint not found: ${cliPath}`)
  }

  const { stdout } = await execFileAsync(
    process.execPath,
    [
      cliPath,
      'meta',
      'query',
      '--root',
      docsDir,
      '--domain-profile',
      profilePath,
      '--json',
    ],
    {
      cwd: catalogDir,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: options.timeoutMs ?? 30_000,
    },
  )

  const trimmed = stdout.trim()
  const parsed = JSON.parse(trimmed) as RawMetaQueryOutput
  const rawRecords = parsed.records ?? []

  const skills: CatalogSkillRecord[] = []
  const rawWorkflows: CatalogWorkflowContractRecord[] = []
  const agents: CatalogAgentProfileRecord[] = []
  const exposures: CatalogServiceExposureRecord[] = []

  for (const rec of rawRecords) {
    const data = rec.data ?? {}
    const filePath = rec.filePath ?? ''
    const recordKey = rec.recordKey ?? `${filePath}#0`
    const recordDir = dirname(join(docsDir, filePath))
    const provenance: CatalogRecordProvenance = {
      recordKey,
      filePath,
      ...(rec.recordDigest ? { recordDigest: rec.recordDigest } : {}),
      catalogScope: typeof data.catalogScope === 'string' ? data.catalogScope : 'unknown',
      owner: typeof data.owner === 'string' ? data.owner : 'unknown',
    }

    switch (rec.recipeId) {
      case 'skill-spec': {
        const id = asNonEmptyString(data.id ?? rec.identity, 'id', recordKey)
        skills.push({
          ...provenance,
          recipeId: 'skill-spec',
          id,
          name: asNonEmptyString(data.name, 'name', recordKey),
          domain: asNonEmptyString(data.domain, 'domain', recordKey),
          version: asNonEmptyString(data.version, 'version', recordKey),
          status: parseCatalogStatus(data.status, recordKey),
          requiredTools: asStringArray(data.requiredTools),
          methodProse: asNonEmptyString(data.methodProse, 'methodProse', recordKey),
          verificationProse: asStringArray(data.verificationProse),
        })
        break
      }
      case 'workflow-contract': {
        const id = asNonEmptyString(data.id ?? rec.identity, 'id', recordKey)
        const blueprintPath = asNonEmptyString(data.blueprintPath, 'blueprintPath', recordKey)
        const resolvedBlueprintPath = resolve(recordDir, blueprintPath)
        if (!existsSync(resolvedBlueprintPath)) {
          throw new Error(
            `Workflow '${id}' references missing blueprintPath '${blueprintPath}' (${resolvedBlueprintPath})`,
          )
        }
        const explicitInputSchemaPath =
          typeof data.inputSchemaRef === 'string'
            ? data.inputSchemaRef
            : typeof data.inputSchemaPath === 'string'
              ? data.inputSchemaPath
              : undefined
        const explicitOutputSchemaPath =
          typeof data.outputSchemaRef === 'string'
            ? data.outputSchemaRef
            : typeof data.outputSchemaPath === 'string'
              ? data.outputSchemaPath
              : undefined

        rawWorkflows.push({
          ...provenance,
          recipeId: 'workflow-contract',
          id,
          name: asNonEmptyString(data.name, 'name', recordKey),
          status: parseCatalogStatus(data.status, recordKey),
          executionKind: parseWorkflowExecutionKind(data.executionKind, recordKey),
          blueprintPath,
          resolvedBlueprintPath,
          approvalPolicy: parseApprovalPolicy(data.approvalPolicy, recordKey),
          ...(typeof data.featuredMcpTool === 'string' && data.featuredMcpTool.trim()
            ? { featuredMcpTool: data.featuredMcpTool.trim() }
            : {}),
          validationGates: asStringArray(data.validationGates),
          procedureSummary: asNonEmptyString(data.procedureSummary, 'procedureSummary', recordKey),
          ...(explicitInputSchemaPath
            ? { inputSchemaRef: loadJsonSchemaRef(explicitInputSchemaPath, recordDir) }
            : {}),
          ...(explicitOutputSchemaPath
            ? { outputSchemaRef: loadJsonSchemaRef(explicitOutputSchemaPath, recordDir) }
            : {}),
        })
        break
      }
      case 'agent-profile': {
        const id = asNonEmptyString(data.id ?? rec.identity, 'id', recordKey)
        const inputSchemaPath = asNonEmptyString(data.inputSchemaPath, 'inputSchemaPath', recordKey)
        const outputSchemaPath = asNonEmptyString(
          data.outputSchemaPath,
          'outputSchemaPath',
          recordKey,
        )
        agents.push({
          ...provenance,
          recipeId: 'agent-profile',
          id,
          name: asNonEmptyString(data.name, 'name', recordKey),
          role: asNonEmptyString(data.role, 'role', recordKey),
          status: parseCatalogStatus(data.status, recordKey),
          runtimeKind: parseRuntimeKind(data.runtimeKind, recordKey),
          sessionMode: parseSessionMode(data.sessionMode, recordKey),
          modelTier: parseModelTier(data.modelTier, recordKey),
          workspacePolicy: parseWorkspacePolicy(data.workspacePolicy, recordKey),
          skills: asStringArray(data.skills),
          workflows: asStringArray(data.workflows),
          subagents: asStringArray(data.subagents),
          tools: asStringArray(data.tools),
          mcpServers: asStringArray(data.mcpServers),
          inputSchemaPath,
          outputSchemaPath,
          inputSchemaRef: loadJsonSchemaRef(inputSchemaPath, recordDir),
          outputSchemaRef: loadJsonSchemaRef(outputSchemaPath, recordDir),
          validationGates: asStringArray(data.validationGates),
          instructionsProse: asNonEmptyString(data.instructionsProse, 'instructionsProse', recordKey),
          policyNotes: asStringArray(data.policyNotes),
        })
        break
      }
      case 'service-exposure': {
        const id = asNonEmptyString(data.id ?? rec.identity, 'id', recordKey)
        exposures.push({
          ...provenance,
          recipeId: 'service-exposure',
          id,
          name: asNonEmptyString(data.name, 'name', recordKey),
          status: parseCatalogStatus(data.status, recordKey),
          targetAgent: asNonEmptyString(data.targetAgent, 'targetAgent', recordKey),
          targetWorkflows: asStringArray(data.targetWorkflows),
          acpEnabled: asBoolean(data.acpEnabled, false),
          acpProtocolVersion: asNonEmptyString(
            data.acpProtocolVersion,
            'acpProtocolVersion',
            recordKey,
          ),
          acpCapabilities: asStringArray(data.acpCapabilities),
          mcpEnabled: asBoolean(data.mcpEnabled, false),
          mcpTransport: parseMcpTransport(data.mcpTransport, recordKey),
          mcpExposedTools: asStringArray(data.mcpExposedTools),
          permissionBridgeMode: parseApprovalPolicy(data.permissionBridgeMode, recordKey),
          exposureNotes: asNonEmptyString(data.exposureNotes, 'exposureNotes', recordKey),
        })
        break
      }
      default:
        break
    }
  }

  const skillsById = new Map<string, CatalogSkillRecord>(skills.map((s) => [s.id, s]))
  const agentsById = new Map<string, CatalogAgentProfileRecord>(agents.map((a) => [a.id, a]))

  // Link workflow contracts to their owning agent's input/output JSON Schema refs when not explicitly overridden
  const workflows: CatalogWorkflowContractRecord[] = rawWorkflows.map((wf) => {
    const owningAgent = agents.find((a) => a.workflows.includes(wf.id))
    return {
      ...wf,
      ...(wf.inputSchemaRef
        ? {}
        : owningAgent
          ? { inputSchemaRef: owningAgent.inputSchemaRef }
          : {}),
      ...(wf.outputSchemaRef
        ? {}
        : owningAgent
          ? { outputSchemaRef: owningAgent.outputSchemaRef }
          : {}),
    }
  })

  const workflowsById = new Map<string, CatalogWorkflowContractRecord>(
    workflows.map((w) => [w.id, w]),
  )
  const exposuresById = new Map<string, CatalogServiceExposureRecord>(
    exposures.map((e) => [e.id, e]),
  )

  // Fail-closed referential integrity verification across catalog records
  for (const agent of agents) {
    for (const skillId of agent.skills) {
      if (!skillsById.has(skillId)) {
        throw new Error(`Agent '${agent.id}' references unknown skill '${skillId}'`)
      }
    }
    for (const workflowId of agent.workflows) {
      if (!workflowsById.has(workflowId)) {
        throw new Error(`Agent '${agent.id}' references unknown workflow '${workflowId}'`)
      }
    }
    for (const subId of agent.subagents) {
      if (!agentsById.has(subId)) {
        throw new Error(`Agent '${agent.id}' references unknown subagent '${subId}'`)
      }
    }
  }
  for (const exp of exposures) {
    if (!agentsById.has(exp.targetAgent)) {
      throw new Error(`Exposure '${exp.id}' references unknown targetAgent '${exp.targetAgent}'`)
    }
    for (const wfId of exp.targetWorkflows) {
      if (!workflowsById.has(wfId)) {
        throw new Error(`Exposure '${exp.id}' references unknown targetWorkflow '${wfId}'`)
      }
    }
  }

  return {
    catalogDir,
    docsDir,
    profilePath,
    loadedAt: new Date().toISOString(),
    totalRecords: parsed.totalRecords ?? rawRecords.length,
    skills,
    workflows,
    agents,
    exposures,
    skillsById,
    workflowsById,
    agentsById,
    exposuresById,
  }
}

// ============================================================================
// Execution-Layer Workspace Policy & PermissionPolicy Binding
// ============================================================================

export class WorkspacePolicyViolationError extends Error {
  readonly code = 'WORKSPACE_POLICY_VIOLATION'
  readonly agentId: string
  readonly workspacePolicy: AgentWorkspacePolicy
  readonly operation: string

  constructor(params: {
    readonly agentId: string
    readonly workspacePolicy: AgentWorkspacePolicy
    readonly operation: string
    readonly message?: string
  }) {
    super(
      params.message ??
        `Workspace policy violation for '${params.agentId}' (policy=${params.workspacePolicy}): operation '${params.operation}' is denied.`,
    )
    this.name = 'WorkspacePolicyViolationError'
    this.agentId = params.agentId
    this.workspacePolicy = params.workspacePolicy
    this.operation = params.operation
  }
}

export const WORKSPACE_POLICY_RANK: Readonly<Record<AgentWorkspacePolicy, number>> = {
  'read-only': 0,
  'isolated-write': 1,
  'workspace-write': 2,
}

export const READ_ONLY_WORKSPACE_TOOLS = [
  WORKSPACE_TOOLS.FILESYSTEM.READ_FILE,
  WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES,
  WORKSPACE_TOOLS.FILESYSTEM.FILE_STAT,
  WORKSPACE_TOOLS.FILESYSTEM.GREP,
  WORKSPACE_TOOLS.SEARCH.SEARCH,
  WORKSPACE_TOOLS.LSP.LSP_INSPECT,
] as const

export const MUTATING_WORKSPACE_TOOLS = [
  WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE,
  WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE,
  WORKSPACE_TOOLS.FILESYSTEM.DELETE,
  WORKSPACE_TOOLS.FILESYSTEM.MKDIR,
  WORKSPACE_TOOLS.FILESYSTEM.AST_EDIT,
  WORKSPACE_TOOLS.FILESYSTEM.APPLY_PATCH,
  WORKSPACE_TOOLS.SEARCH.INDEX,
  WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
  WORKSPACE_TOOLS.SANDBOX.KILL_PROCESS,
] as const

const READ_TOOL_SET = new Set<string>(READ_ONLY_WORKSPACE_TOOLS)
const EDIT_TOOL_SET = new Set<string>([
  WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE,
  WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE,
  WORKSPACE_TOOLS.FILESYSTEM.DELETE,
  WORKSPACE_TOOLS.FILESYSTEM.MKDIR,
  WORKSPACE_TOOLS.FILESYSTEM.AST_EDIT,
  WORKSPACE_TOOLS.FILESYSTEM.APPLY_PATCH,
  WORKSPACE_TOOLS.SEARCH.INDEX,
  'write_file',
  'edit_file',
  'delete_file',
  'apply_patch',
  'mkdir',
])
const EXECUTE_TOOL_SET = new Set<string>([
  WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
  WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT,
  WORKSPACE_TOOLS.SANDBOX.KILL_PROCESS,
  'execute_command',
  'bash',
  'shell',
])

/**
 * Classifies workspace, MCP, and custom tool names into Mastra `AgentController` `ToolCategory`.
 */
export function resolveWorkspaceToolCategory(toolName: string): ToolCategory {
  if (READ_TOOL_SET.has(toolName) || toolName === 'read_file' || toolName === 'list_files') {
    return 'read'
  }
  if (EDIT_TOOL_SET.has(toolName)) {
    return 'edit'
  }
  if (EXECUTE_TOOL_SET.has(toolName)) {
    return 'execute'
  }
  if (toolName.startsWith('mcp_') || toolName.startsWith('mcp:')) {
    return 'mcp'
  }
  if (
    toolName.includes('write') ||
    toolName.includes('edit') ||
    toolName.includes('delete') ||
    toolName.includes('patch') ||
    toolName.includes('mkdir')
  ) {
    return 'edit'
  }
  if (toolName.includes('exec') || toolName.includes('shell') || toolName.includes('command')) {
    return 'execute'
  }
  if (
    toolName.includes('read') ||
    toolName.includes('list') ||
    toolName.includes('search') ||
    toolName.includes('grep') ||
    toolName.includes('validator') ||
    toolName.includes('checker')
  ) {
    return 'read'
  }
  return 'other'
}

/**
 * Maps an `agent-profile`'s `workspacePolicy` to concrete Mastra `AgentController` `PermissionRules`.
 * Enforces Invariant #3: ACP/catalog declarations MUST be enforced at the execution layer.
 */
export function buildPermissionRulesForWorkspacePolicy(
  workspacePolicy: AgentWorkspacePolicy,
  approvalPolicy: ApprovalPolicy = 'permission-bridge',
): PermissionRules {
  if (workspacePolicy === 'read-only') {
    const deniedTools: Partial<Record<string, PermissionPolicy>> = {}
    for (const toolName of MUTATING_WORKSPACE_TOOLS) {
      deniedTools[toolName] = 'deny'
    }
    deniedTools.write_file = 'deny'
    deniedTools.edit_file = 'deny'
    deniedTools.delete_file = 'deny'
    deniedTools.apply_patch = 'deny'
    deniedTools.execute_command = 'deny'
    return {
      categories: {
        read: 'allow',
        edit: 'deny',
        execute: 'deny',
        mcp: 'allow',
        other: 'ask',
      },
      tools: deniedTools,
    }
  }

  if (workspacePolicy === 'isolated-write') {
    const editPolicy: PermissionPolicy = approvalPolicy === 'auto' ? 'allow' : 'ask'
    return {
      categories: {
        read: 'allow',
        edit: editPolicy,
        execute: 'ask',
        mcp: 'allow',
        other: 'ask',
      },
      tools: {
        [WORKSPACE_TOOLS.FILESYSTEM.DELETE]: 'ask',
        [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: 'ask',
      },
    }
  }

  return {
    categories: {
      read: 'allow',
      edit: 'allow',
      execute: approvalPolicy === 'auto' ? 'allow' : 'ask',
      mcp: 'allow',
      other: 'ask',
    },
    tools: {},
  }
}

/**
 * Builds Mastra `WorkspaceToolsConfig` corresponding to `workspacePolicy`.
 * In `read-only` mode all mutating workspace tools are hard-disabled (`enabled: false`).
 */
export function buildWorkspaceToolsConfigForPolicy(
  workspacePolicy: AgentWorkspacePolicy,
): WorkspaceToolsConfig {
  if (workspacePolicy === 'read-only') {
    return {
      [WORKSPACE_TOOLS.FILESYSTEM.READ_FILE]: { enabled: true, requireApproval: false },
      [WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES]: { enabled: true, requireApproval: false },
      [WORKSPACE_TOOLS.FILESYSTEM.FILE_STAT]: { enabled: true, requireApproval: false },
      [WORKSPACE_TOOLS.FILESYSTEM.GREP]: { enabled: true, requireApproval: false },
      [WORKSPACE_TOOLS.SEARCH.SEARCH]: { enabled: true, requireApproval: false },
      [WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]: { enabled: false },
      [WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]: { enabled: false },
      [WORKSPACE_TOOLS.FILESYSTEM.DELETE]: { enabled: false },
      [WORKSPACE_TOOLS.FILESYSTEM.MKDIR]: { enabled: false },
      [WORKSPACE_TOOLS.FILESYSTEM.APPLY_PATCH]: { enabled: false },
      [WORKSPACE_TOOLS.FILESYSTEM.AST_EDIT]: { enabled: false },
      [WORKSPACE_TOOLS.SEARCH.INDEX]: { enabled: false },
      [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: { enabled: false },
    }
  }

  if (workspacePolicy === 'isolated-write') {
    return {
      [WORKSPACE_TOOLS.FILESYSTEM.READ_FILE]: { enabled: true, requireApproval: false },
      [WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES]: { enabled: true, requireApproval: false },
      [WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]: {
        enabled: true,
        requireApproval: true,
        requireReadBeforeWrite: true,
      },
      [WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]: { enabled: true, requireApproval: true },
      [WORKSPACE_TOOLS.FILESYSTEM.DELETE]: { enabled: true, requireApproval: true },
      [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: { enabled: true, requireApproval: true },
    }
  }

  return {
    [WORKSPACE_TOOLS.FILESYSTEM.READ_FILE]: { enabled: true, requireApproval: false },
    [WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]: { enabled: true, requireApproval: false },
    [WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]: { enabled: true, requireApproval: false },
    [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: { enabled: true, requireApproval: true },
  }
}

/**
 * Fail-closed check ensuring a runtime request cannot escalate beyond an agent's catalog `workspacePolicy`.
 */
export function assertWorkspacePolicyNotEscalated(
  agentId: string,
  configuredPolicy: AgentWorkspacePolicy,
  requestedPolicy: AgentWorkspacePolicy,
): void {
  if (WORKSPACE_POLICY_RANK[requestedPolicy] > WORKSPACE_POLICY_RANK[configuredPolicy]) {
    throw new WorkspacePolicyViolationError({
      agentId,
      workspacePolicy: configuredPolicy,
      operation: `escalate:${configuredPolicy}->${requestedPolicy}`,
      message: `Workspace policy escalation denied for '${agentId}': catalog enforces '${configuredPolicy}' but request asked for '${requestedPolicy}'.`,
    })
  }
}

export function evaluatePermissionRulesForTool(
  rules: PermissionRules,
  toolName: string,
): PermissionPolicy {
  const direct = rules.tools[toolName]
  if (direct) return direct
  const category = resolveWorkspaceToolCategory(toolName)
  return rules.categories[category] ?? 'ask'
}

// ============================================================================
// Virtual Read-Only Mastra `SkillSource` Materialized from `md-meta` `skill-spec`
// ============================================================================

function toAgentSkillSlug(skillId: string): string {
  return skillId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64)
}

function yamlSingleQuoted(text: string): string {
  return `'${text.replace(/'/g, "''")}'`
}

function renderCatalogSkillMd(skill: CatalogSkillRecord): string {
  const slug = toAgentSkillSlug(skill.id)
  const description = `${skill.id}: ${skill.name} (${skill.domain} v${skill.version})`.slice(0, 1024)
  const verificationBullets =
    skill.verificationProse.length > 0
      ? skill.verificationProse.map((item) => `- ${item}`).join('\n')
      : '- Verify outputs conform to the declared schema and evidence gates.'

  return [
    '---',
    `name: ${slug}`,
    `description: ${yamlSingleQuoted(description)}`,
    'metadata:',
    `  catalogSkillId: ${yamlSingleQuoted(skill.id)}`,
    `  domain: ${yamlSingleQuoted(skill.domain)}`,
    `  version: ${yamlSingleQuoted(skill.version)}`,
    `  requiredTools: ${yamlSingleQuoted(skill.requiredTools.join(', '))}`,
    '---',
    '',
    `# ${skill.id} — ${skill.name}`,
    '',
    '## Execution Method',
    '',
    skill.methodProse,
    '',
    '## Verification Checklist',
    '',
    verificationBullets,
    '',
  ].join('\n')
}

/**
 * In-memory, read-only Mastra `SkillSource` that projects `md-meta` `skill-spec` (`SKILL-*`)
 * records into Mastra's native `WorkspaceSkills` discovery pipeline without writing temp files.
 */
export class MdMetaCatalogSkillSource implements SkillSource {
  private readonly createdAt = new Date()
  private readonly rootDir: string
  private readonly files = new Map<string, string>()
  private readonly slugs: string[] = []

  constructor(skills: readonly CatalogSkillRecord[], rootDir = 'skills') {
    this.rootDir = rootDir.replace(/^\/+|\/+$/g, '')
    for (const skill of skills) {
      const slug = toAgentSkillSlug(skill.id)
      this.slugs.push(slug)
      this.files.set(`${this.rootDir}/${slug}/SKILL.md`, renderCatalogSkillMd(skill))
    }
  }

  private normalizePath(rawPath: string): string {
    return rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '')
  }

  async exists(path: string): Promise<boolean> {
    const norm = this.normalizePath(path)
    if (norm === this.rootDir) return true
    if (this.files.has(norm)) return true
    return this.slugs.some((slug) => norm === `${this.rootDir}/${slug}`)
  }

  async stat(path: string): Promise<SkillSourceStat> {
    const norm = this.normalizePath(path)
    const content = this.files.get(norm)
    if (content !== undefined) {
      return {
        name: norm.split('/').pop() ?? 'SKILL.md',
        type: 'file',
        size: Buffer.byteLength(content, 'utf8'),
        createdAt: this.createdAt,
        modifiedAt: this.createdAt,
        mimeType: 'text/markdown',
      }
    }
    if (norm === this.rootDir || this.slugs.some((slug) => norm === `${this.rootDir}/${slug}`)) {
      return {
        name: norm.split('/').pop() ?? this.rootDir,
        type: 'directory',
        size: 0,
        createdAt: this.createdAt,
        modifiedAt: this.createdAt,
      }
    }
    throw new Error(`ENOENT in MdMetaCatalogSkillSource: ${path}`)
  }

  async readFile(path: string): Promise<string> {
    const norm = this.normalizePath(path)
    const content = this.files.get(norm)
    if (content === undefined) {
      throw new Error(`ENOENT in MdMetaCatalogSkillSource: ${path}`)
    }
    return content
  }

  async readdir(path: string): Promise<SkillSourceEntry[]> {
    const norm = this.normalizePath(path)
    if (norm === this.rootDir) {
      return this.slugs.map((slug) => ({ name: slug, type: 'directory' }))
    }
    const matchingSlug = this.slugs.find((slug) => norm === `${this.rootDir}/${slug}`)
    if (matchingSlug) {
      return [{ name: 'SKILL.md', type: 'file' }]
    }
    return []
  }

  async realpath(path: string): Promise<string> {
    return this.normalizePath(path)
  }
}

// ============================================================================
// Mastra `Agent` + `Workspace/Skills` + `AgentController` Dynamic Assembly
// ============================================================================

const PermissionPolicyZod = z.enum(['allow', 'ask', 'deny'])

export const CatalogControllerStateZodSchema = z.object({
  agentId: z.string(),
  workspacePolicy: z.enum(['read-only', 'isolated-write', 'workspace-write']),
  permissionRules: z.object({
    categories: z.record(z.string(), PermissionPolicyZod),
    tools: z.record(z.string(), PermissionPolicyZod),
  }),
})

export type CatalogControllerState = {
  agentId: string
  workspacePolicy: AgentWorkspacePolicy
  permissionRules: PermissionRules
}

/**
 * Compiles Mastra `Agent` instructions purely from `md-meta` Axis A prose (`instructionsProse`,
 * `policyNotes`), attached `SKILL-*` procedures, `WF-*` summaries, and schema contracts.
 */
export function compileAgentInstructions(
  profile: CatalogAgentProfileRecord,
  skills: readonly CatalogSkillRecord[],
  workflows: readonly CatalogWorkflowContractRecord[],
): string {
  const sections: string[] = [
    `# Specialist Agent: ${profile.id} (${profile.name})`,
    `Role: ${profile.role}`,
    `Workspace Policy: ${profile.workspacePolicy}`,
    `Validation Gates: ${profile.validationGates.join(', ')}`,
    '',
    '## Role & Judgment Criteria',
    profile.instructionsProse,
  ]

  if (profile.policyNotes.length > 0) {
    sections.push('', '## Policy & Guardrails')
    for (const note of profile.policyNotes) {
      sections.push(`- ${note}`)
    }
  }

  if (skills.length > 0) {
    sections.push('', '## Bound Skills')
    for (const skill of skills) {
      sections.push(`### ${skill.id} — ${skill.name} (v${skill.version})`)
      sections.push(skill.methodProse)
      if (skill.verificationProse.length > 0) {
        sections.push('Verification Checklist:')
        for (const item of skill.verificationProse) {
          sections.push(`- ${item}`)
        }
      }
    }
  }

  if (workflows.length > 0) {
    sections.push('', '## Bound Workflow Contracts')
    for (const wf of workflows) {
      sections.push(
        `- ${wf.id} (${wf.executionKind}, approval=${wf.approvalPolicy}): ${wf.procedureSummary}`,
      )
    }
  }

  sections.push(
    '',
    '## Structured Output Contract',
    `Respond ONLY with valid JSON conforming to schema '${profile.outputSchemaRef.schemaId ?? profile.outputSchemaPath}'.`,
  )

  return sections.join('\n')
}

export interface CreateCatalogAgentRuntimeOptions {
  readonly catalog: LoadedAgentCatalog
  readonly agentId: string
  /** Optional root directory mounted in LocalFilesystem (defaults to `catalog.catalogDir`). */
  readonly workspaceBasePath?: string
  /** Optional model override (e.g. `MockLanguageModelV3` for deterministic offline tests). */
  readonly model?: MastraModelConfig
  /** Optional Mastra storage backend (defaults to `InMemoryStore`). */
  readonly storage?: MastraCompositeStore
  /** Optional deterministic tool bindings passed to Mastra `Agent`. */
  readonly tools?: ToolsInput
  /** Additional protected roots checked by `assertSafeArtifactIsolationPath` for `isolated-write`. */
  readonly extraProtectedRoots?: readonly string[]
}

export interface CatalogAgentRuntime {
  readonly catalog: LoadedAgentCatalog
  readonly profile: CatalogAgentProfileRecord
  readonly skills: readonly CatalogSkillRecord[]
  readonly workflows: readonly CatalogWorkflowContractRecord[]
  readonly exposure?: CatalogServiceExposureRecord
  readonly compiledInstructions: string
  readonly permissionRules: PermissionRules
  readonly workspace: Workspace<LocalFilesystem>
  readonly agent: Agent
  readonly controller: AgentController<CatalogControllerState>
  evaluateToolPermission(toolName: string): PermissionPolicy
  assertToolAllowed(toolName: string): void
  createBoundSession(options?: {
    readonly sessionId?: string
    readonly threadId?: string
    readonly tags?: Record<string, string>
  }): Promise<Session<CatalogControllerState>>
  deleteBoundSession(sessionId: string): Promise<void>
  dispose(): Promise<void>
}

function resolveDefaultModelConfig(profile: CatalogAgentProfileRecord): MastraModelConfig {
  const decision = resolveModelLadder({
    stage: 'architecture-design',
    qualityOverride: profile.modelTier,
  })
  return `openai/${decision.primaryModel}` as MastraModelConfig
}

/**
 * Assembles a live Mastra `Agent`, policy-enforced `Workspace` (`LocalFilesystem` + `WorkspaceSkills`),
 * and `AgentController` from a dynamically loaded `md-meta` `agent-profile`.
 */
export async function createCatalogAgentRuntime(
  options: CreateCatalogAgentRuntimeOptions,
): Promise<CatalogAgentRuntime> {
  const profile = options.catalog.agentsById.get(options.agentId)
  if (!profile) {
    throw new Error(
      `Unknown agentId '${options.agentId}' in catalog '${options.catalog.catalogDir}'. Available: [${options.catalog.agents.map((a) => a.id).join(', ')}]`,
    )
  }

  const skills = profile.skills.map((skillId) => {
    const found = options.catalog.skillsById.get(skillId)
    if (!found) {
      throw new Error(`Missing skill '${skillId}' referenced by '${profile.id}'`)
    }
    return found
  })

  const workflows = profile.workflows.map((wfId) => {
    const found = options.catalog.workflowsById.get(wfId)
    if (!found) {
      throw new Error(`Missing workflow '${wfId}' referenced by '${profile.id}'`)
    }
    return found
  })

  const exposure = options.catalog.exposures.find((e) => e.targetAgent === profile.id)
  const rawBasePath = resolve(options.workspaceBasePath ?? options.catalog.catalogDir)
  const basePath =
    profile.workspacePolicy === 'isolated-write'
      ? assertSafeArtifactIsolationPath(rawBasePath, options.extraProtectedRoots)
      : rawBasePath

  const isReadOnly = profile.workspacePolicy === 'read-only'
  const filesystem = new LocalFilesystem({
    id: `fs:${profile.id}`,
    basePath,
    readOnly: isReadOnly,
    contained: true,
  })

  const skillSource = new MdMetaCatalogSkillSource(skills, 'skills')
  const workspace = new Workspace({
    id: `ws:${profile.id}`,
    name: `${profile.id} Workspace (${profile.workspacePolicy})`,
    filesystem,
    skills: ['skills'],
    skillSource,
    tools: buildWorkspaceToolsConfigForPolicy(profile.workspacePolicy),
  })
  await workspace.init()

  const compiledInstructions = compileAgentInstructions(profile, skills, workflows)
  const permissionRules = buildPermissionRulesForWorkspacePolicy(
    profile.workspacePolicy,
    exposure?.permissionBridgeMode ?? 'permission-bridge',
  )

  const model = options.model ?? resolveDefaultModelConfig(profile)
  const agent = new Agent({
    id: profile.id,
    name: profile.name,
    instructions: compiledInstructions,
    model,
    workspace,
    ...(options.tools ? { tools: options.tools } : {}),
  })

  const storage = options.storage ?? new InMemoryStore()
  const controller = new AgentController<CatalogControllerState>({
    id: `controller:${profile.id}`,
    resourceId: profile.id,
    storage,
    agent,
    workspace,
    stateSchema: CatalogControllerStateZodSchema as never,
    initialState: {
      agentId: profile.id,
      workspacePolicy: profile.workspacePolicy,
      permissionRules,
    },
    modes: [
      {
        id: profile.role,
        name: profile.name,
        description: profile.instructionsProse,
        instructions: profile.policyNotes.join('\n'),
        ...(isReadOnly ? { availableTools: [...READ_ONLY_WORKSPACE_TOOLS, ...profile.tools] } : {}),
        metadata: {
          default: true,
          agentId: profile.id,
          workspacePolicy: profile.workspacePolicy,
          sessionMode: profile.sessionMode,
        },
      },
    ],
    toolCategoryResolver: resolveWorkspaceToolCategory,
    registerAgents: true,
  })
  await controller.init()

  const activeSessionIds = new Set<string>()

  const evaluateToolPermission = (toolName: string): PermissionPolicy =>
    evaluatePermissionRulesForTool(permissionRules, toolName)

  const assertToolAllowed = (toolName: string): void => {
    const decision = evaluateToolPermission(toolName)
    if (decision === 'deny') {
      throw new WorkspacePolicyViolationError({
        agentId: profile.id,
        workspacePolicy: profile.workspacePolicy,
        operation: toolName,
      })
    }
  }

  const createBoundSession: CatalogAgentRuntime['createBoundSession'] = async (sessionOpts = {}) => {
    const sessionId = sessionOpts.sessionId ?? `${profile.id}:sess:${randomUUID().slice(0, 8)}`
    const session = await controller.createSession({
      id: sessionId,
      resourceId: profile.id,
      ...(sessionOpts.threadId ? { threadId: sessionOpts.threadId } : {}),
      ...(sessionOpts.tags ? { tags: sessionOpts.tags } : {}),
      workspace,
    })
    activeSessionIds.add(sessionId)
    return session
  }

  const deleteBoundSession: CatalogAgentRuntime['deleteBoundSession'] = async (sessionId) => {
    try {
      await controller.deleteSession({ sessionId })
    } finally {
      activeSessionIds.delete(sessionId)
    }
  }

  const dispose = async (): Promise<void> => {
    for (const sid of [...activeSessionIds]) {
      await deleteBoundSession(sid)
    }
    await workspace.destroy()
  }

  return {
    catalog: options.catalog,
    profile,
    skills,
    workflows,
    ...(exposure ? { exposure } : {}),
    compiledInstructions,
    permissionRules,
    workspace,
    agent,
    controller,
    evaluateToolPermission,
    assertToolAllowed,
    createBoundSession,
    deleteBoundSession,
    dispose,
  }
}

export async function loadAgentCatalogRuntime(
  options: LoadAgentCatalogOptions &
    Omit<CreateCatalogAgentRuntimeOptions, 'catalog' | 'agentId'> & {
      readonly agentId?: string
    } = {},
): Promise<CatalogAgentRuntime> {
  const catalog = await loadAgentCatalog(options)
  const targetAgentId = options.agentId ?? catalog.agents[0]?.id
  if (!targetAgentId) {
    throw new Error(`No agent-profile records found in catalog '${catalog.catalogDir}'.`)
  }
  return await createCatalogAgentRuntime({
    catalog,
    agentId: targetAgentId,
    ...(options.workspaceBasePath ? { workspaceBasePath: options.workspaceBasePath } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.storage ? { storage: options.storage } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.extraProtectedRoots ? { extraProtectedRoots: options.extraProtectedRoots } : {}),
  })
}

// ============================================================================
// `mastra-local` `AgentDelegationBridge` (Fail-Closed JSON Schema + Gate Enforcement)
// ============================================================================

export interface MastraLocalExecutionContext {
  readonly runtime: CatalogAgentRuntime
  readonly session: Session<CatalogControllerState>
  readonly request: AgentDelegationRequest
  readonly normalizedInput: Record<string, unknown>
  readonly workflow?: CatalogWorkflowContractRecord
  readonly inputSchema: JsonSchemaObject
  readonly outputSchema: JsonSchemaObject
}

export interface MastraLocalExecutionOutcome {
  readonly completed: boolean
  readonly output?: unknown
  readonly rawText?: string
  readonly touchedFiles?: readonly string[]
  readonly foregroundState?: AcpForegroundState
  readonly failureReason?: string
}

export type MastraLocalAgentExecutor = (
  ctx: MastraLocalExecutionContext,
) => Promise<MastraLocalExecutionOutcome> | MastraLocalExecutionOutcome

export type DelegationValidationGateEvaluator = (ctx: {
  readonly gateId: string
  readonly output: unknown
  readonly outputSchema: JsonSchemaObject
  readonly profile: CatalogAgentProfileRecord
  readonly workflow?: CatalogWorkflowContractRecord
  readonly request: AgentDelegationRequest
}) => { readonly passed: boolean; readonly diagnostics: readonly string[] }

export interface CreateMastraLocalDelegationBridgeOptions {
  readonly catalog: LoadedAgentCatalog
  readonly workspaceBasePath?: string
  readonly model?: MastraModelConfig
  readonly modelByAgentId?: Readonly<Record<string, MastraModelConfig>>
  readonly storage?: MastraCompositeStore
  readonly runtimes?: ReadonlyMap<string, CatalogAgentRuntime>
  /**
   * Optional custom executor (e.g. deterministic stub for tests).
   * When omitted, delegates directly through Mastra `AgentController` `Session.sendMessage()`.
   */
  readonly executor?: MastraLocalAgentExecutor
  /**
   * Allowed delegation protocols handled by this bridge.
   * Defaults to `['mastra-local']` (strict fail-closed).
   */
  readonly acceptedProtocols?: readonly AgentDelegateProtocol[]
  /**
   * Controls pre-execution input schema validation against `inputSchemaRef`.
   * - `'strip-envelope'` (default): removes procedure correlation envelope key `workflowId` when it
   *   matches `request.correlation.workflowId` and is not declared on `inputSchema.properties`.
   * - `'strict'`: validates `request.input` verbatim.
   * - `'off'`: skips input schema validation (output validation is ALWAYS enforced).
   */
  readonly validateInput?: 'strip-envelope' | 'strict' | 'off'
  readonly customValidationGates?: Readonly<Record<string, DelegationValidationGateEvaluator>>
}

export interface MastraLocalDelegationBridge extends AgentDelegationBridge {
  readonly protocol: 'mastra-local'
  readonly catalog: LoadedAgentCatalog
  getRuntime(agentId: string): Promise<CatalogAgentRuntime>
  dispose(): Promise<void>
}

function parseJsonObjectFromAssistantText(rawText: string): {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: string
} {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { ok: false, error: 'Empty agent response; expected JSON matching outputSchemaRef.' }
  }
  const fencedMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fencedMatch?.[1]?.trim() ?? trimmed
  try {
    return { ok: true, value: JSON.parse(candidate) }
  } catch (err) {
    const firstBrace = candidate.indexOf('{')
    const lastBrace = candidate.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return { ok: true, value: JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) }
      } catch {
        // fall through
      }
    }
    return {
      ok: false,
      error: `Failed to parse structured JSON output: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

function resolveWorkflowForRequest(
  catalog: LoadedAgentCatalog,
  profile: CatalogAgentProfileRecord,
  request: AgentDelegationRequest,
): CatalogWorkflowContractRecord | undefined {
  const inputWorkflowId =
    typeof request.input.workflowId === 'string' ? request.input.workflowId : undefined
  const candidates = [
    inputWorkflowId,
    request.correlation.workflowId,
    ...profile.workflows,
  ].filter((id): id is string => Boolean(id))

  for (const id of candidates) {
    const exact = catalog.workflowsById.get(id)
    if (exact) return exact
  }
  if (profile.workflows.length === 1) {
    return catalog.workflowsById.get(profile.workflows[0]!)
  }
  return undefined
}

function normalizeDelegationInput(
  rawInput: Record<string, unknown>,
  correlationWorkflowId: string,
  inputSchema: JsonSchemaObject,
  mode: 'strip-envelope' | 'strict' | 'off',
): Record<string, unknown> {
  if (mode !== 'strip-envelope') return rawInput
  const declaredProps = inputSchema.properties ?? {}
  if (
    Object.prototype.hasOwnProperty.call(rawInput, 'workflowId') &&
    !Object.prototype.hasOwnProperty.call(declaredProps, 'workflowId') &&
    rawInput.workflowId === correlationWorkflowId
  ) {
    const { workflowId: _ignored, ...rest } = rawInput
    return rest
  }
  return rawInput
}

function runDeterministicValidationGates(params: {
  readonly output: unknown
  readonly outputSchema: JsonSchemaObject
  readonly profile: CatalogAgentProfileRecord
  readonly workflow?: CatalogWorkflowContractRecord
  readonly request: AgentDelegationRequest
  readonly touchedFiles: readonly string[]
  readonly customGates?: Readonly<Record<string, DelegationValidationGateEvaluator>>
}): { readonly passed: boolean; readonly diagnostics: readonly string[] } {
  const diagnostics: string[] = []

  // 1. Read-only workspace mutation check (always enforced)
  if (params.profile.workspacePolicy === 'read-only' && params.touchedFiles.length > 0) {
    diagnostics.push(
      `[workspace-policy] read-only agent '${params.profile.id}' attempted to mutate files: [${params.touchedFiles.join(', ')}]`,
    )
  }

  // 2. Output JSON Schema validation (ALWAYS enforced regardless of declared gate list)
  const schemaCheck = validateJsonSchema(params.outputSchema, params.output)
  if (!schemaCheck.valid) {
    for (const d of schemaCheck.diagnostics) {
      diagnostics.push(`[schema-compliance] ${d}`)
    }
  }

  // 3. Evaluate all declared validation gates (union of request, workflow, and agent profile)
  const gateIds = new Set<string>([
    ...params.profile.validationGates,
    ...(params.workflow?.validationGates ?? []),
    ...params.request.validationGates,
  ])

  for (const gateId of gateIds) {
    if (gateId === 'schema-compliance') {
      continue // already executed above
    }
    if (gateId === 'evidence-required') {
      const obj =
        params.output !== null && typeof params.output === 'object' && !Array.isArray(params.output)
          ? (params.output as Record<string, unknown>)
          : undefined
      const refs = obj?.evidenceRefs
      if (
        !Array.isArray(refs) ||
        refs.length === 0 ||
        !refs.every((r) => typeof r === 'string' && r.trim().length > 0)
      ) {
        diagnostics.push(
          `[evidence-required] output must include at least one non-empty string in 'evidenceRefs'`,
        )
      }
      continue
    }
    const custom = params.customGates?.[gateId]
    if (custom) {
      const customRes = custom({
        gateId,
        output: params.output,
        outputSchema: params.outputSchema,
        profile: params.profile,
        workflow: params.workflow,
        request: params.request,
      })
      if (!customRes.passed) {
        for (const d of customRes.diagnostics) {
          diagnostics.push(`[${gateId}] ${d}`)
        }
      }
    }
  }

  return {
    passed: diagnostics.length === 0,
    diagnostics,
  }
}

async function executeViaControllerSession(
  ctx: MastraLocalExecutionContext,
): Promise<MastraLocalExecutionOutcome> {
  let streamedText = ''
  let streamError: Error | undefined
  let endedReason: string | undefined

  const unsubscribe = ctx.session.subscribe((event) => {
    if (event.type === 'message_update' && event.event.type === 'text-delta') {
      streamedText += event.event.delta
    } else if (event.type === 'error') {
      streamError = event.error
    } else if (event.type === 'agent_end') {
      endedReason = event.reason
    }
  })

  try {
    const promptPayload = JSON.stringify(
      {
        agentId: ctx.runtime.profile.id,
        workflowId: ctx.workflow?.id ?? ctx.request.correlation.workflowId,
        correlation: ctx.request.correlation,
        workspacePolicy: ctx.runtime.profile.workspacePolicy,
        input: ctx.normalizedInput,
      },
      null,
      2,
    )
    await ctx.session.sendMessage({
      content: `Execute your assigned task and reply ONLY with JSON matching your output schema.\n\n${promptPayload}`,
    })
  } finally {
    unsubscribe()
  }

  const display = ctx.session.displayState.get()
  const foregroundState: AcpForegroundState =
    display.pendingApprovals.size > 0 || display.pendingSuspensions.size > 0
      ? 'requires_action'
      : display.isRunning
        ? 'running'
        : 'idle'

  const touchedFiles = [...display.modifiedFiles.keys()]

  if (streamError) {
    return {
      completed: false,
      rawText: streamedText,
      touchedFiles,
      foregroundState,
      failureReason: streamError.message,
    }
  }

  if (endedReason === 'error' || endedReason === 'aborted') {
    return {
      completed: false,
      rawText: streamedText,
      touchedFiles,
      foregroundState,
      failureReason: `AgentController run ended with reason='${endedReason}'.`,
    }
  }

  const parsed = parseJsonObjectFromAssistantText(streamedText)
  if (!parsed.ok) {
    return {
      completed: true,
      rawText: streamedText,
      output: streamedText,
      touchedFiles,
      foregroundState,
      failureReason: parsed.error,
    }
  }

  return {
    completed: true,
    rawText: streamedText,
    output: parsed.value,
    touchedFiles,
    foregroundState,
  }
}

/**
 * Creates a `mastra-local` `AgentDelegationBridge` backed by dynamically loaded `agent-catalog`
 * Mastra `Agent` + `Workspace` + `AgentController` instances.
 *
 * Enforces:
 *   1. Strict `workspacePolicy` non-escalation and `read-only` isolation.
 *   2. Workflow/Agent JSON Schema validation (`outputSchemaRef` / `review-result.schema.json`).
 *   3. Fail-closed `completed && validationPassed && (foregroundState === undefined || foregroundState === 'idle')`.
 */
export function createMastraLocalDelegationBridge(
  options: CreateMastraLocalDelegationBridgeOptions,
): MastraLocalDelegationBridge {
  const acceptedProtocols = new Set<AgentDelegateProtocol>(
    options.acceptedProtocols ?? ['mastra-local'],
  )
  const validateInputMode = options.validateInput ?? 'strip-envelope'
  const managedRuntimes = new Map<string, CatalogAgentRuntime>()
  const runtimePromises = new Map<string, Promise<CatalogAgentRuntime>>()
  const externalRuntimes = options.runtimes ?? new Map<string, CatalogAgentRuntime>()
  const persistentSessions = new Map<string, Session<CatalogControllerState>>()

  const getRuntime = async (agentId: string): Promise<CatalogAgentRuntime> => {
    const ext = externalRuntimes.get(agentId)
    if (ext) return ext
    const cached = managedRuntimes.get(agentId)
    if (cached) return cached
    const inflight = runtimePromises.get(agentId)
    if (inflight) return inflight
    const model = options.modelByAgentId?.[agentId] ?? options.model
    const creating = createCatalogAgentRuntime({
      catalog: options.catalog,
      agentId,
      ...(options.workspaceBasePath ? { workspaceBasePath: options.workspaceBasePath } : {}),
      ...(model ? { model } : {}),
      ...(options.storage ? { storage: options.storage } : {}),
    })
      .then((created) => {
        managedRuntimes.set(agentId, created)
        return created
      })
      .finally(() => {
        runtimePromises.delete(agentId)
      })
    runtimePromises.set(agentId, creating)
    return creating
  }

  const delegate: MastraLocalDelegationBridge['delegate'] = async (
    request: AgentDelegationRequest,
  ): Promise<AgentDelegationResult> => {
    if (!acceptedProtocols.has(request.protocol)) {
      const reason = `MastraLocalDelegationBridge rejected protocol '${request.protocol}' (accepted: [${[...acceptedProtocols].join(', ')}]).`
      return {
        completed: false,
        validationPassed: false,
        passed: false,
        agentId: request.agentId,
        protocol: 'mastra-local',
        foregroundState: 'idle',
        validationDiagnostics: [`[protocol] ${reason}`],
        failureReason: reason,
      }
    }

    const profile = options.catalog.agentsById.get(request.agentId)
    if (!profile) {
      const reason = `Unknown agent '${request.agentId}' in loaded agent-catalog.`
      return {
        completed: false,
        validationPassed: false,
        passed: false,
        agentId: request.agentId,
        protocol: 'mastra-local',
        foregroundState: 'idle',
        validationDiagnostics: [`[catalog] ${reason}`],
        failureReason: reason,
      }
    }

    // Enforce workspacePolicy non-escalation fail-closed before executing
    try {
      assertWorkspacePolicyNotEscalated(
        profile.id,
        profile.workspacePolicy,
        request.workspacePolicy,
      )
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      return {
        completed: false,
        validationPassed: false,
        passed: false,
        agentId: profile.id,
        protocol: 'mastra-local',
        foregroundState: 'idle',
        validationDiagnostics: [`[workspace-policy] ${reason}`],
        failureReason: reason,
      }
    }

    const workflow = resolveWorkflowForRequest(options.catalog, profile, request)
    const inputSchema = workflow?.inputSchemaRef?.schema ?? profile.inputSchemaRef.schema
    const outputSchema = workflow?.outputSchemaRef?.schema ?? profile.outputSchemaRef.schema

    const normalizedInput = normalizeDelegationInput(
      request.input,
      request.correlation.workflowId,
      inputSchema,
      validateInputMode,
    )

    if (validateInputMode !== 'off') {
      const inputCheck = validateJsonSchema(inputSchema, normalizedInput)
      if (!inputCheck.valid) {
        const diagnostics = inputCheck.diagnostics.map((d) => `[input-schema] ${d}`)
        return {
          completed: false,
          validationPassed: false,
          passed: false,
          agentId: profile.id,
          protocol: 'mastra-local',
          foregroundState: 'idle',
          validationDiagnostics: diagnostics,
          failureReason: `Input schema validation failed: ${diagnostics.join('; ')}`,
        }
      }
    }

    const runtime = await getRuntime(profile.id)
    const sessionKey =
      request.sessionMode === 'persistent'
        ? `${profile.id}:${request.correlation.processId || request.correlation.runId}`
        : `${profile.id}:ephemeral:${randomUUID().slice(0, 8)}`

    let session: Session<CatalogControllerState>
    if (request.sessionMode === 'persistent' && persistentSessions.has(sessionKey)) {
      session = persistentSessions.get(sessionKey)!
    } else {
      session = await runtime.createBoundSession({
        sessionId: sessionKey,
        tags: {
          agentId: profile.id,
          workspacePolicy: profile.workspacePolicy,
          workflowId: workflow?.id ?? request.correlation.workflowId,
        },
      })
      if (request.sessionMode === 'persistent') {
        persistentSessions.set(sessionKey, session)
      }
    }

    try {
      const execCtx: MastraLocalExecutionContext = {
        runtime,
        session,
        request,
        normalizedInput,
        ...(workflow ? { workflow } : {}),
        inputSchema,
        outputSchema,
      }

      const outcome = options.executor
        ? await options.executor(execCtx)
        : await executeViaControllerSession(execCtx)

      const touchedFiles = outcome.touchedFiles ?? []
      const foregroundState: AcpForegroundState = outcome.foregroundState ?? 'idle'
      const gateResult = outcome.completed
        ? runDeterministicValidationGates({
            output: outcome.output,
            outputSchema,
            profile,
            workflow,
            request,
            touchedFiles,
            customGates: options.customValidationGates,
          })
        : {
            passed: false,
            diagnostics: outcome.failureReason ? [outcome.failureReason] : ['Execution did not complete'],
          }

      const validationPassed = outcome.completed && gateResult.passed
      const settledState = foregroundState === 'idle'
      const passed = outcome.completed && validationPassed && settledState

      const failureReason = passed
        ? undefined
        : outcome.failureReason ??
          (!settledState
            ? `Agent '${profile.id}' ended in unsettled foregroundState='${foregroundState}'.`
            : `Deterministic output validation failed: ${gateResult.diagnostics.join('; ')}`)

      return {
        completed: outcome.completed,
        validationPassed,
        passed,
        agentId: profile.id,
        protocol: 'mastra-local',
        sessionId: sessionKey,
        foregroundState,
        ...(outcome.output !== undefined ? { output: outcome.output } : {}),
        ...(touchedFiles.length > 0 ? { touchedFiles } : {}),
        ...(gateResult.diagnostics.length > 0
          ? { validationDiagnostics: gateResult.diagnostics }
          : {}),
        ...(failureReason ? { failureReason } : {}),
      }
    } finally {
      if (request.sessionMode === 'ephemeral') {
        await runtime.deleteBoundSession(sessionKey)
      }
    }
  }

  const dispose = async (): Promise<void> => {
    persistentSessions.clear()
    for (const runtime of managedRuntimes.values()) {
      await runtime.dispose()
    }
    managedRuntimes.clear()
  }

  return {
    protocol: 'mastra-local',
    catalog: options.catalog,
    delegate,
    getRuntime,
    dispose,
  }
}
