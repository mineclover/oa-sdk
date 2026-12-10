/**
 * 4-Layer Deterministic Prompt Architecture (`L0` System Invariants via `PromptPackRegistry` ->
 * `L1` Dynamic Recipe & Ref Contract -> `L2` Auto-Synthesized Minimal Specimen ->
 * `L3` Workspace Context + Gate/Missing-Link Remediation).
 *
 * Emits pure AI SDK v7 `ModelMessage[]` + `system` backed by `md-meta-prompt-pack/v1`
 * with zero LangChain dependencies and zero hardcoded domain branches.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelMessage } from 'ai'
import {
  createDefaultPromptPackRegistry,
  type PromptPackRegistry,
  type PromptSetReference,
} from './prompt-pack.js'
import type { RecipeAssignmentBundle, RecipeFieldSpec } from './recipe-studio.js'

export interface LayeredPromptBuildInput {
  readonly taskId: string
  readonly title: string
  readonly prompt: string
  readonly workspaceDir: string
  readonly contextFiles: readonly string[]
  readonly recipeBundle?: RecipeAssignmentBundle
  readonly initialDiagnostics?: readonly string[]
  readonly remediationFeedback?: string
  readonly promptRegistry?: PromptPackRegistry
  readonly promptRef?: PromptSetReference
}

export interface LayeredAuthoringPromptOutput {
  readonly system: string
  readonly messages: readonly ModelMessage[]
  readonly layersApplied: readonly string[]
  readonly appliedFragmentIds: readonly string[]
  readonly packId: string
  readonly packVersion: string
  readonly templateId: string
  readonly langfusePromptName?: string
}

function synthesizeExampleFieldValue(field: RecipeFieldSpec, recipeId: string, owner?: string): string {
  if (field.path === 'defaultSectionSchema') {
    return recipeId
  }
  if (field.path === 'owner') {
    return owner ?? 'platform-team'
  }
  if (field.path === 'id') {
    const cleanPrefix = recipeId
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toUpperCase()
      .slice(0, 12)
    return `${cleanPrefix || 'ENTITY'}-001`
  }
  if (field.enumValues && field.enumValues.length > 0) {
    return field.enumValues[0]!
  }
  if (field.valueType === 'integer' || field.valueType === 'number') {
    return String(field.min ?? 100)
  }
  if (field.valueType === 'boolean') {
    return 'true'
  }
  return `${field.path}-example`
}

export function synthesizeMinimalRecipeSpecimen(bundle: RecipeAssignmentBundle): string {
  const { recipe, collectHeadings } = bundle
  const fmLines: string[] = []
  for (const f of recipe.frontmatterFields) {
    if (f.path === 'defaultSectionSchema' || f.required) {
      if (f.valueType === 'string[]') {
        fmLines.push(`${f.path}:\n  - example-item`)
      } else {
        fmLines.push(`${f.path}: ${synthesizeExampleFieldValue(f, recipe.id, recipe.owner)}`)
      }
    }
  }

  const headingOwnedPaths = new Set<string>()
  const headingBlocks: string[] = []
  for (const [slot, rawCfg] of Object.entries(collectHeadings)) {
    const cfg = rawCfg as {
      labels?: readonly string[]
      to?: string
      format?: string
      required?: boolean
    }
    if (cfg.to) headingOwnedPaths.add(cfg.to)
    if (cfg.required) {
      const label = cfg.labels?.[0] ?? slot
      const sampleBody =
        cfg.format === 'bullets' ? '- example-item' : 'Concise summary text.'
      headingBlocks.push(`#### ${label}\n\n${sampleBody}`)
    }
  }

  const yamlLines: string[] = []
  for (const f of recipe.sectionFields) {
    if (!f.required || headingOwnedPaths.has(f.path)) continue
    if (f.valueType === 'string[]') {
      yamlLines.push(`${f.path}:\n  - example-item`)
    } else {
      yamlLines.push(`${f.path}: ${synthesizeExampleFieldValue(f, recipe.id, recipe.owner)}`)
    }
  }

  return [
    '```markdown',
    '---',
    ...fmLines,
    '---',
    '',
    '### <ID> — <Title>',
    '',
    `\`\`\`yaml meta schema=${recipe.id}`,
    ...yamlLines,
    '```',
    ...(headingBlocks.length > 0 ? ['', ...headingBlocks] : []),
    '```',
  ].join('\n')
}

export function buildLayeredAuthoringPrompt(
  input: LayeredPromptBuildInput,
): LayeredAuthoringPromptOutput {
  const registry = input.promptRegistry ?? createDefaultPromptPackRegistry(input.workspaceDir)
  const ref: PromptSetReference = input.promptRef ?? {
    packId: 'core-md-meta-pack',
    templateId: 'full-document-author',
  }

  // L1 & L2: Dynamic Recipe Contract + Auto-Synthesized Specimen
  const recipeSection = input.recipeBundle
    ? [
        input.recipeBundle.promptContract,
        '',
        '### L2 최소 유효 스니펫 (레시피 계약 기반 자동 합성)',
        synthesizeMinimalRecipeSpecimen(input.recipeBundle),
      ]
    : []

  // L3: Context Files + Initial Diagnostics
  const contextBlocks = input.contextFiles
    .filter((rel) => existsSync(join(input.workspaceDir, rel)))
    .map((rel) => {
      const content = readFileSync(join(input.workspaceDir, rel), 'utf8')
      return `=== FILE: ${rel} ===\n\`\`\`markdown\n${content}\n\`\`\``
    })

  const diagnosticsSection = input.initialDiagnostics?.length
    ? [
        '',
        '## Initial Workspace Diagnostics Detected',
        ...input.initialDiagnostics.map((d) => `- ${d}`),
      ]
    : []

  const body = [
    ...recipeSection,
    ...(recipeSection.length > 0 ? [''] : []),
    `## Task: ${input.taskId} — ${input.title}`,
    '',
    input.prompt,
    ...diagnosticsSection,
    '',
    '## Local Workspace Context',
    '',
    ...contextBlocks,
  ].join('\n')

  const compiled = registry.compilePromptSet({
    ref,
    body,
    ...(input.remediationFeedback ? { remediationFeedback: input.remediationFeedback } : {}),
  })

  return {
    system: compiled.system,
    messages: compiled.messages,
    layersApplied: input.recipeBundle ? ['L0', 'L1', 'L2', 'L3'] : ['L0', 'L3'],
    appliedFragmentIds: compiled.appliedFragmentIds,
    packId: compiled.packId,
    packVersion: compiled.packVersion,
    templateId: compiled.templateId,
    ...(compiled.langfusePromptName ? { langfusePromptName: compiled.langfusePromptName } : {}),
  }
}
