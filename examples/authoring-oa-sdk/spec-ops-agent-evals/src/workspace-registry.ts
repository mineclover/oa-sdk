/**
 * Decoupled Domain Workspace Registry for Studio, Slot-Filling, and DAG Runtimes.
 *
 * Eliminates hardcoded `spec-ops | evidence-flow-graph` branches so new domains
 * (such as `character-bible` or caller-provided custom workspaces) plug in declaratively.
 */

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { DEFAULT_SPEC_OPS_DIR } from './recipe-studio.js'

export const EVIDENCE_FLOW_GRAPH_DIR = resolve(
  import.meta.dirname,
  '../../evidence-flow-graph',
)

export const CHARACTER_BIBLE_DIR = resolve(
  import.meta.dirname,
  '../../character-bible',
)

export const AGENT_CATALOG_DIR = resolve(
  import.meta.dirname,
  '../../agent-catalog',
)

export type BuiltinStudioWorkspaceId =
  | 'spec-ops'
  | 'evidence-flow-graph'
  | 'character-bible'
  | 'agent-catalog'

export type StudioWorkspaceId = BuiltinStudioWorkspaceId | (string & {})

export type WorkspaceGradingStrategy = 'spec-ops-4gate' | 'missing-link-gate'

export interface StudioWorkspaceDescriptor {
  readonly id: string
  readonly label: string
  readonly dir: string
  readonly gradingStrategy: WorkspaceGradingStrategy
  readonly defaultTitle: string
  readonly defaultContextFiles: readonly string[]
  readonly defaultTargetPaths: readonly string[]
  readonly samplePrompt?: string
}

export function createBuiltinWorkspaceDescriptors(options?: {
  readonly specOpsDir?: string
}): readonly StudioWorkspaceDescriptor[] {
  const specOpsDir = options?.specOpsDir ?? DEFAULT_SPEC_OPS_DIR
  const descriptors: StudioWorkspaceDescriptor[] = [
    {
      id: 'spec-ops',
      label: 'spec-ops (Interface & Spec Pipeline)',
      dir: specOpsDir,
      gradingStrategy: 'spec-ops-4gate',
      defaultTitle: 'Freeform Studio Authoring Request',
      defaultContextFiles: [
        'docs/DOCUMENTATION-GUIDE.md',
        'config/interface-spec.marker-profile.json',
        'config/profile.json',
        'docs/README.md',
      ],
      defaultTargetPaths: ['docs/specs/authoring-interface-spec.md'],
      samplePrompt:
        'IF-009 Webhook Dispatch 인터페이스를 추가하고 검증 시나리오와 README 허브 링크를 유지하세요.',
    },
    {
      id: 'evidence-flow-graph',
      label: 'evidence-flow-graph (관계 그래프 · 미싱링크 검증)',
      dir: EVIDENCE_FLOW_GRAPH_DIR,
      gradingStrategy: 'missing-link-gate',
      defaultTitle: 'Evidence Flow Relationship Graph Authoring',
      defaultContextFiles: [
        'config/profile.json',
        'docs/README.md',
        'docs/flows/support-ticket-nodes.md',
        'docs/flows/support-ticket-edges.md',
        'docs/flows/support-ticket-fsm-store.md',
        'docs/flows/support-ticket-evidence.md',
      ],
      defaultTargetPaths: [
        'docs/flows/support-ticket-nodes.md',
        'docs/flows/support-ticket-edges.md',
      ],
      samplePrompt:
        'Channel.slack 분기용 EFN-SLACK-AGENT 노드와 EFE-CLS-TO-SLACK / EFE-SLACK-TO-RESP 간선을 미싱링크 없이 추가하세요.',
    },
  ]

  if (existsSync(CHARACTER_BIBLE_DIR)) {
    descriptors.push({
      id: 'character-bible',
      label: 'character-bible (단일 .tsp SSOT · 캐릭터/관계 설정)',
      dir: CHARACTER_BIBLE_DIR,
      gradingStrategy: 'missing-link-gate',
      defaultTitle: 'Character Bible Authoring Request',
      defaultContextFiles: [
        'docs/DOCUMENTATION-GUIDE.md',
        'config/profile.json',
        'docs/README.md',
      ],
      defaultTargetPaths: ['docs/README.md'],
      samplePrompt:
        '신규 캐릭터 프로필과 기존 캐릭터 간 관계(section-ref)를 Axis A 규칙과 미싱링크 없이 추가하세요.',
    })
  }

  if (existsSync(AGENT_CATALOG_DIR)) {
    descriptors.push({
      id: 'agent-catalog',
      label: 'agent-catalog (Mastra + ACP v2 + MCP 전문 에이전트 카탈로그)',
      dir: AGENT_CATALOG_DIR,
      gradingStrategy: 'missing-link-gate',
      defaultTitle: 'Professional Agent Catalog Authoring Request',
      defaultContextFiles: [
        'docs/DOCUMENTATION-GUIDE.md',
        'config/profile.json',
        'docs/README.md',
      ],
      defaultTargetPaths: ['docs/agents/architecture-reviewer.md'],
      samplePrompt:
        '신규 전문 에이전트(AGENT-*), 스킬(SKILL-*), 워크플로 계약(WF-*), ACP v2/MCP 노출 바인딩(EXP-*)을 section-ref와 resource-path 무결성을 유지하며 추가하세요.',
    })
  }

  return descriptors
}

export function createWorkspaceDirMap(options?: {
  readonly specOpsDir?: string
  readonly workspaceDirs?: Readonly<Record<string, string>>
}): Record<string, string> {
  const dirs: Record<string, string> = {}
  for (const desc of createBuiltinWorkspaceDescriptors({ specOpsDir: options?.specOpsDir })) {
    dirs[desc.id] = desc.dir
  }
  if (options?.workspaceDirs) {
    for (const [id, dir] of Object.entries(options.workspaceDirs)) {
      dirs[id] = dir
    }
  }
  return dirs
}

export function createWorkspaceDescriptorMap(options?: {
  readonly specOpsDir?: string
  readonly workspaceDirs?: Readonly<Record<string, string>>
  readonly workspaces?: readonly StudioWorkspaceDescriptor[]
}): Map<string, StudioWorkspaceDescriptor> {
  const map = new Map<string, StudioWorkspaceDescriptor>()
  for (const desc of createBuiltinWorkspaceDescriptors({ specOpsDir: options?.specOpsDir })) {
    map.set(desc.id, desc)
  }
  if (options?.workspaceDirs) {
    for (const [id, dir] of Object.entries(options.workspaceDirs)) {
      const existing = map.get(id)
      map.set(
        id,
        existing
          ? { ...existing, dir }
          : {
              id,
              label: id,
              dir,
              gradingStrategy: 'missing-link-gate',
              defaultTitle: `${id} Studio Authoring Request`,
              defaultContextFiles: [
                'docs/DOCUMENTATION-GUIDE.md',
                'config/profile.json',
                'docs/README.md',
              ],
              defaultTargetPaths: ['docs/README.md'],
            },
      )
    }
  }
  if (options?.workspaces) {
    for (const custom of options.workspaces) {
      map.set(custom.id, custom)
    }
  }
  return map
}
