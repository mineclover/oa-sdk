/**
 * Shared Declarative Prompt Pack Specification & Inheritance Registry (`md-meta-prompt-pack/v1`).
 *
 * Unifies prompt fragments and templates across:
 *   - Full-document authoring (`authorDocument` / `buildLayeredAuthoringPrompt`)
 *   - Non-destructive Slot-Filling (`fillProcedureStage` / `buildSlotFillPromptMessages`)
 *   - Multi-stage Mastra DAG pipelines (`compileProcedureToMastraWorkflow`)
 *   - Reviewer / critique stages
 *
 * Framework-agnostic: emits `{ role, content }[]` (`AuthoringMessage[]`) structurally
 * assignable to Vercel AI SDK v7 `ModelMessage[]` with zero external SDK dependencies.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'

export const PROMPT_PACK_FORMAT = 'md-meta-prompt-pack/v1' as const

export interface AuthoringMessage {
  readonly role: 'system' | 'user' | 'assistant'
  readonly content: string
}

export const PromptFragmentSpecZodSchema = z.object({
  id: z.string().min(1).describe('Unique fragment identifier within a pack'),
  role: z.enum(['system', 'user']).default('system'),
  title: z.string().min(1),
  content: z.string().min(1),
  tags: z.array(z.string().min(1)).default([]),
})

export type PromptFragmentSpec = z.infer<typeof PromptFragmentSpecZodSchema>

export const PromptTemplateSpecZodSchema = z.object({
  id: z.string().min(1).describe('Template identifier referenced by workflows and blueprints'),
  description: z.string().min(1),
  kind: z.enum(['full-document', 'slot-fill', 'review', 'custom']).default('custom'),
  systemFragmentIds: z.array(z.string().min(1)).default([]),
  userFragmentIds: z.array(z.string().min(1)).default([]),
  bodyTemplate: z.string().default('{{body}}'),
})

export type PromptTemplateSpec = z.infer<typeof PromptTemplateSpecZodSchema>

export const LangfusePromptLinkZodSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1).optional(),
})

export const PromptPackZodSchema = z.object({
  format: z.literal(PROMPT_PACK_FORMAT),
  id: z.string().min(1),
  version: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  extendsPackId: z
    .string()
    .min(1)
    .optional()
    .describe('Optional parent pack ID whose fragments and templates are inherited and overridable'),
  fragments: z.array(PromptFragmentSpecZodSchema).default([]),
  templates: z.array(PromptTemplateSpecZodSchema).default([]),
  langfusePromptMapping: z.record(z.string(), LangfusePromptLinkZodSchema).optional(),
})

export type PromptPack = z.infer<typeof PromptPackZodSchema>

export const PromptSetReferenceZodSchema = z.object({
  packId: z.string().min(1),
  templateId: z.string().min(1),
  extraFragmentIds: z.array(z.string().min(1)).optional(),
  variables: z.record(z.string(), z.string()).optional(),
  langfusePromptName: z.string().min(1).optional(),
  inlineAppend: z.string().optional(),
})

export type PromptSetReference = z.infer<typeof PromptSetReferenceZodSchema>

export interface ResolvedPromptPack {
  readonly id: string
  readonly version: string
  readonly title: string
  readonly description: string
  readonly inheritanceChain: readonly string[]
  readonly fragmentsById: ReadonlyMap<string, PromptFragmentSpec>
  readonly templatesById: ReadonlyMap<string, PromptTemplateSpec>
  readonly langfusePromptMapping: Readonly<Record<string, { readonly name: string; readonly label?: string | undefined }>>
}

export interface CompiledPromptSet {
  readonly packId: string
  readonly packVersion: string
  readonly templateId: string
  readonly inheritanceChain: readonly string[]
  readonly appliedFragmentIds: readonly string[]
  readonly system: string
  readonly messages: readonly AuthoringMessage[]
  readonly langfusePromptName?: string
}

export const CORE_MD_META_PROMPT_PACK: PromptPack = {
  format: PROMPT_PACK_FORMAT,
  id: 'core-md-meta-pack',
  version: '1.0.0',
  title: 'Core md-meta Shared Prompt Pack',
  description:
    'Shared invariants for Axis A heading ownership, section-ref grounding, non-placeholder discipline, full-document authoring, and slot-filling patches.',
  fragments: [
    {
      id: 'axis-a-ownership',
      role: 'system',
      title: 'Axis A Heading Single-Ownership Invariant',
      tags: ['axis-a', 'invariant'],
      content: [
        'AXIS A OWNERSHIP (CRITICAL):',
        '- Any field listed as a `collectHeadings` `to:` target (ownedByHeadingSlot) is owned strictly by its Markdown prose heading (`#### <Label>`).',
        '- NEVER write a `collectHeadings` `to:` target inside raw YAML (`yaml meta` blocks or `sectionSets`). Keep narrative fields exclusively under their prose heading / `proseUpdates`.',
      ].join('\n'),
    },
    {
      id: 'section-ref-grounding',
      role: 'system',
      title: 'Section Reference & Candidate Target Grounding',
      tags: ['missing-link', 'section-ref'],
      content: [
        'GRAPH & REFERENCE GROUNDING:',
        '- For any `section-ref` field (`fromNode`, `toNode`, `ownerNode`, `targetNodes`, `targetEdges`, etc.), select ONLY existing IDs present in `candidateTargets` or `idsByRecipe` (or declared within the same atomic change batch).',
        '- Never invent dangling IDs or broken relative `resource-path` targets.',
      ].join('\n'),
    },
    {
      id: 'no-placeholder-policy',
      role: 'system',
      title: 'No Placeholders or Deferred Stubs',
      tags: ['quality'],
      content: [
        'NO PLACEHOLDER POLICY:',
        '- Never leave `TBD`, `<TBD>`, `TODO`, `<TODO>`, `FIXME`, or Korean stub placeholders (`미정`, `작성 예정`) in YAML fields or prose headings.',
        '- Always match recipe `enumValues` and `pattern` constraints verbatim, and express string[] fields as YAML/JSON string arrays.',
      ].join('\n'),
    },
    {
      id: 'full-doc-json-contract',
      role: 'system',
      title: 'Full-Document Single JSON Object Output Contract',
      tags: ['full-document'],
      content: [
        'FULL-DOCUMENT AUTHORING CONTRACT:',
        '- Respond with ONE valid JSON object `{ "summary": "...", "files": [{ "path": "docs/...", "content": "..." }] }`.',
        '- All paths must stay inside `docs/` and emit complete, self-contained file contents without `...` omission comments.',
      ].join('\n'),
    },
    {
      id: 'slot-fill-patch-contract',
      role: 'system',
      title: 'Non-Destructive Slot-Filling Patch Contract',
      tags: ['slot-fill'],
      content: [
        'NON-DESTRUCTIVE SLOT-FILLING CONTRACT:',
        '- Fill ONLY the open/broken slots listed per target entity using structured `SlotFillBatchProposal` patches.',
        '- Emit `kind="frontmatter"` in `frontmatterSets`, `kind="section"` in `sectionSets`, and `kind="prose"` in `proseUpdates` (`mode="replace"`).',
        '- NEVER alter unrelated fields, entities, or surrounding Markdown prose.',
      ].join('\n'),
    },
    {
      id: 'review-critique-contract',
      role: 'system',
      title: 'Structured Stage Review Contract',
      tags: ['review'],
      content: [
        'STAGE REVIEW CONTRACT:',
        '- Inspect every changed entity for Axis A compliance, missing-link closure, and domain consistency before approval.',
      ].join('\n'),
    },
    {
      id: 'remediation-checklist-header',
      role: 'user',
      title: 'Previous Attempt Remediation Header',
      tags: ['remediation'],
      content: '## Previous Attempt Remediation Feedback (MUST FIX)',
    },
  ],
  templates: [
    {
      id: 'full-document-author',
      description: 'Shared prompt template for full-document md-meta authoring workflows',
      kind: 'full-document',
      systemFragmentIds: [
        'full-doc-json-contract',
        'axis-a-ownership',
        'section-ref-grounding',
        'no-placeholder-policy',
      ],
      userFragmentIds: [],
      bodyTemplate: '{{body}}',
    },
    {
      id: 'slot-fill-patch',
      description: 'Shared prompt template for non-destructive procedure slot-filling workflows',
      kind: 'slot-fill',
      systemFragmentIds: [
        'slot-fill-patch-contract',
        'axis-a-ownership',
        'section-ref-grounding',
        'no-placeholder-policy',
      ],
      userFragmentIds: [],
      bodyTemplate: '{{body}}',
    },
    {
      id: 'reviewer-critique',
      description: 'Shared prompt template for automated review/critique steps',
      kind: 'review',
      systemFragmentIds: ['review-critique-contract', 'axis-a-ownership', 'section-ref-grounding'],
      userFragmentIds: [],
      bodyTemplate: '{{body}}',
    },
  ],
  langfusePromptMapping: {
    'full-document-author': { name: 'md-meta/full-document-author', label: 'production' },
    'slot-fill-patch': { name: 'md-meta/slot-fill-patch', label: 'production' },
    'reviewer-critique': { name: 'md-meta/reviewer-critique', label: 'production' },
  },
}

function interpolateTemplateVars(
  text: string,
  variables: Readonly<Record<string, string>>,
): string {
  return text.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (full, key: string) => {
    return Object.prototype.hasOwnProperty.call(variables, key) ? variables[key]! : full
  })
}

export class PromptPackRegistry {
  private readonly rawPacks = new Map<string, PromptPack>()

  register(rawPack: unknown): PromptPack {
    const pack = PromptPackZodSchema.parse(rawPack)
    this.rawPacks.set(pack.id, pack)
    return pack
  }

  hasPack(packId: string): boolean {
    return this.rawPacks.has(packId)
  }

  getPack(packId: string): PromptPack | undefined {
    return this.rawPacks.get(packId)
  }

  listPacks(): readonly PromptPack[] {
    return Array.from(this.rawPacks.values()).sort((a, b) => a.id.localeCompare(b.id))
  }

  loadWorkspaceDirectory(workspaceDir: string): readonly PromptPack[] {
    const promptsDir = join(workspaceDir, 'prompts')
    if (!existsSync(promptsDir)) {
      return []
    }
    const files = readdirSync(promptsDir)
      .filter((name) => name.endsWith('.prompt-pack.json'))
      .sort()
    const loaded: PromptPack[] = []
    for (const fileName of files) {
      const abs = join(promptsDir, fileName)
      const parsed = PromptPackZodSchema.parse(JSON.parse(readFileSync(abs, 'utf8')))
      loaded.push(this.register(parsed))
    }
    return loaded
  }

  resolvePack(packId: string): ResolvedPromptPack {
    const lineage: PromptPack[] = []
    const visited = new Set<string>()
    let curId: string | undefined = packId

    while (curId) {
      if (visited.has(curId)) {
        throw new Error(
          `Circular PromptPack inheritance detected: ${[...visited, curId].join(' -> ')}`,
        )
      }
      const pack = this.rawPacks.get(curId)
      if (!pack) {
        throw new Error(`Unknown PromptPack '${curId}' referenced while resolving '${packId}'.`)
      }
      visited.add(curId)
      lineage.unshift(pack)
      curId = pack.extendsPackId
    }

    const fragmentsById = new Map<string, PromptFragmentSpec>()
    const templatesById = new Map<string, PromptTemplateSpec>()
    const langfusePromptMapping: Record<string, { name: string; label?: string | undefined }> = {}

    for (const layer of lineage) {
      for (const fragment of layer.fragments) {
        fragmentsById.set(fragment.id, fragment)
      }
      for (const template of layer.templates) {
        templatesById.set(template.id, template)
      }
      if (layer.langfusePromptMapping) {
        for (const [k, v] of Object.entries(layer.langfusePromptMapping)) {
          langfusePromptMapping[k] = v
        }
      }
    }

    const leaf = lineage[lineage.length - 1]!
    return {
      id: leaf.id,
      version: leaf.version,
      title: leaf.title,
      description: leaf.description,
      inheritanceChain: lineage.map((p) => p.id),
      fragmentsById,
      templatesById,
      langfusePromptMapping,
    }
  }

  compilePromptSet(params: {
    readonly ref: PromptSetReference
    readonly body?: string
    readonly variables?: Readonly<Record<string, string>>
    readonly remediationFeedback?: string
  }): CompiledPromptSet {
    const resolved = this.resolvePack(params.ref.packId)
    const template = resolved.templatesById.get(params.ref.templateId)
    if (!template) {
      throw new Error(
        `Template '${params.ref.templateId}' not found in resolved PromptPack '${resolved.id}' (chain: ${resolved.inheritanceChain.join(' -> ')}).`,
      )
    }

    const baseVars: Record<string, string> = {
      ...(params.ref.variables ?? {}),
      ...(params.variables ?? {}),
    }
    const renderedInputBody =
      params.body !== undefined ? interpolateTemplateVars(params.body, baseVars) : undefined
    const mergedVars: Record<string, string> = {
      ...baseVars,
      ...(renderedInputBody !== undefined ? { body: renderedInputBody } : {}),
    }

    const appliedFragmentIds: string[] = []
    const systemChunks: string[] = []
    const userChunks: string[] = []

    const appendFragment = (fragId: string, expectedRole?: 'system' | 'user') => {
      const frag = resolved.fragmentsById.get(fragId)
      if (!frag) {
        throw new Error(
          `Fragment '${fragId}' referenced by template '${template.id}' not found in PromptPack '${resolved.id}'.`,
        )
      }
      if (!appliedFragmentIds.includes(frag.id)) {
        appliedFragmentIds.push(frag.id)
      }
      const rendered = interpolateTemplateVars(frag.content, mergedVars)
      const targetRole = expectedRole ?? frag.role
      if (targetRole === 'system') {
        systemChunks.push(rendered)
      } else {
        userChunks.push(rendered)
      }
    }

    for (const fid of template.systemFragmentIds) {
      appendFragment(fid, 'system')
    }
    for (const fid of template.userFragmentIds) {
      appendFragment(fid, 'user')
    }
    for (const fid of params.ref.extraFragmentIds ?? []) {
      appendFragment(fid)
    }

    if (params.ref.inlineAppend && params.ref.inlineAppend.trim().length > 0) {
      systemChunks.push(interpolateTemplateVars(params.ref.inlineAppend.trim(), mergedVars))
    }

    const bodyRendered = interpolateTemplateVars(template.bodyTemplate, mergedVars)
    if (bodyRendered.trim().length > 0 && bodyRendered !== '{{body}}') {
      userChunks.push(bodyRendered)
    }

    if (params.remediationFeedback && params.remediationFeedback.trim().length > 0) {
      const headerFrag = resolved.fragmentsById.get('remediation-checklist-header')
      const headerText = headerFrag
        ? interpolateTemplateVars(headerFrag.content, mergedVars)
        : '## Previous Attempt Remediation Feedback (MUST FIX)'
      if (headerFrag && !appliedFragmentIds.includes(headerFrag.id)) {
        appliedFragmentIds.push(headerFrag.id)
      }
      userChunks.push(`${headerText}\n\n${params.remediationFeedback.trim()}`)
    }

    const mappedLangfuseName =
      params.ref.langfusePromptName ?? resolved.langfusePromptMapping[template.id]?.name

    return {
      packId: resolved.id,
      packVersion: resolved.version,
      templateId: template.id,
      inheritanceChain: resolved.inheritanceChain,
      appliedFragmentIds,
      system: systemChunks.join('\n\n'),
      messages: [
        {
          role: 'user',
          content: userChunks.join('\n\n'),
        },
      ],
      ...(mappedLangfuseName ? { langfusePromptName: mappedLangfuseName } : {}),
    }
  }
}

export function createDefaultPromptPackRegistry(workspaceDir?: string): PromptPackRegistry {
  const registry = new PromptPackRegistry()
  registry.register(CORE_MD_META_PROMPT_PACK)
  if (workspaceDir) {
    registry.loadWorkspaceDirectory(resolve(workspaceDir))
  }
  return registry
}

export function exportPromptPackJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(PromptPackZodSchema, {
    target: 'draft-2020-12',
  }) as Record<string, unknown>
  return {
    $id: 'https://oa-sdk.local/schemas/md-meta-prompt-pack.v1.schema.json',
    title: PROMPT_PACK_FORMAT,
    description: 'Shared declarative PromptPack contract supporting inheritance across workflows and platforms.',
    ...schema,
  }
}
