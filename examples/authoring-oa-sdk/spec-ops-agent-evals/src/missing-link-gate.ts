/**
 * 2-Layer Missing-Link Gate & Graph Verification Inspector powered by
 * `@spec-platform/platform-cli` (`meta check --strict` + DomainHooks + `meta graph --broken/--orphans`).
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  defaultMetaPlatformAdapter,
  type MetaPlatformAdapter,
  type MetaWorkspaceScope,
} from './meta-platform-adapter.js'
import { runPlatformMetaCli } from './recipe-studio.js'

export interface MetaDiagnosticIssue {
  readonly stage: string
  readonly severity: 'error' | 'warning' | 'info'
  readonly code: string
  readonly filePath: string
  readonly line?: number
  readonly message: string
}

export interface DomainHookOutput {
  readonly id: string
  readonly ok: boolean
  readonly exitCode: number
  readonly json?: {
    readonly ok?: boolean
    readonly counts?: Readonly<Record<string, number>>
    readonly issues?: readonly {
      readonly code: string
      readonly severity?: string
      readonly entityId?: string
      readonly filePath?: string
      readonly message: string
    }[]
  }
  readonly stdout?: string
  readonly stderr?: string
}

export interface GraphNodeSummary {
  readonly nodeId: string
  readonly kind: 'record' | 'resource' | 'external' | 'unresolved'
  readonly label: string
  readonly recordKey?: string
  readonly filePath?: string
  readonly identity?: string
  readonly recipeId?: string
  readonly inDegree: number
  readonly outDegree: number
}

export interface GraphEdgeSummary {
  readonly kind: 'section-ref' | 'resource-path' | 'prose-link'
  readonly sourceNodeId: string
  readonly targetNodeId: string
  readonly sourceFilePath: string
  readonly sourceIdentity?: string
  readonly sourceRecipeId: string
  readonly fieldPath?: string
  readonly target: string
  readonly resolvedTarget?: string
  readonly broken: boolean
  readonly brokenReason?: string
}

export interface MissingLinkGateReport {
  readonly passed: boolean
  readonly scannedFiles: number
  readonly registryChecked: number
  readonly failureCodes: readonly string[]
  readonly diagnostics: readonly string[]
  readonly danglingSectionRefs: readonly MetaDiagnosticIssue[]
  readonly schemaMismatches: readonly MetaDiagnosticIssue[]
  readonly missingResourcePaths: readonly MetaDiagnosticIssue[]
  readonly proseLinkParityIssues: readonly MetaDiagnosticIssue[]
  readonly duplicateIdentities: readonly MetaDiagnosticIssue[]
  readonly domainHookIssues: readonly {
    readonly hookId: string
    readonly code: string
    readonly entityId?: string
    readonly filePath?: string
    readonly message: string
  }[]
  readonly brokenGraphEdges: readonly GraphEdgeSummary[]
  readonly orphanNodes: readonly GraphNodeSummary[]
  readonly rootObserverNodes: readonly GraphNodeSummary[]
  readonly otherIssues: readonly MetaDiagnosticIssue[]
}

const ROOT_OBSERVER_RECIPES = new Set(['ef-evidence-binding', 'char-relation'])
const ROOT_OBSERVER_SUFFIX_RE = /(?:-relation|-binding|-link|-observer)$/

function isRootObserverRecipe(
  recipeId: string | undefined,
  extraRootObservers?: ReadonlySet<string>,
): boolean {
  return Boolean(
    recipeId &&
      (ROOT_OBSERVER_RECIPES.has(recipeId) ||
        extraRootObservers?.has(recipeId) ||
        ROOT_OBSERVER_SUFFIX_RE.test(recipeId)),
  )
}

function readExtraRootObservers(workspaceDir: string): ReadonlySet<string> {
  const candidates = [
    join(workspaceDir, 'generated/spec.ir.json'),
    join(workspaceDir, 'schemas/spec.ir.json'),
  ]
  for (const irPath of candidates) {
    if (!existsSync(irPath)) continue
    try {
      const parsed = JSON.parse(readFileSync(irPath, 'utf8')) as {
        rootObserverRecipes?: unknown
      }
      if (Array.isArray(parsed.rootObserverRecipes)) {
        return new Set(
          parsed.rootObserverRecipes.filter(
            (item): item is string => typeof item === 'string' && item.length > 0,
          ),
        )
      }
    } catch {
      // ignore malformed optional IR cache
    }
  }
  return new Set()
}

export function evaluateMissingLinkGate(params: {
  readonly workspaceDir: string
  readonly docsSubdir?: string
  readonly schemasRelPath?: string
  readonly profileRelPath?: string
  readonly adapter?: MetaPlatformAdapter
}): MissingLinkGateReport {
  const adapter = params.adapter ?? defaultMetaPlatformAdapter
  const docsSubdir = params.docsSubdir ?? 'docs'
  const schemasRelPath = params.schemasRelPath ?? 'schemas'
  const profileRelPath = params.profileRelPath ?? 'config/profile.json'
  const scope: MetaWorkspaceScope = {
    workspaceDir: params.workspaceDir,
    docsSubdir,
    schemasRelPath,
    profileRelPath,
  }
  const schemasDir = join(params.workspaceDir, schemasRelPath)
  const extraRootObservers = readExtraRootObservers(params.workspaceDir)

  const checkRes = adapter.check({
    scope,
    strict: true,
  }) as {
    ok: boolean
    exitCode: number
    data?: {
      valid?: boolean
      scannedFiles?: number
      registryChecked?: number
      issues?: MetaDiagnosticIssue[]
      domainHooks?: DomainHookOutput[]
    }
    stdout: string
    stderr: string
    errorMessage?: string
  }

  // If the workspace defines `ef-evidence-binding` (which declares proseLinkSync: 'error'),
  // also audit that recipe under `--profile release-gate` so LINT-001 / LINT-002 parity is enforced.
  const hasEvidenceBindingRecipe = existsSync(
    join(schemasDir, 'ef-evidence-binding.recipe.json'),
  )
  const parityRes = hasEvidenceBindingRecipe
    ? (adapter.check({
        scope,
        profile: 'release-gate',
        recipe: 'ef-evidence-binding',
        strict: true,
        noDomainHooks: true,
      }) as {
        ok: boolean
        exitCode: number
        stdout: string
        stderr: string
        data?: { valid?: boolean; issues?: MetaDiagnosticIssue[] }
      })
    : undefined

  const brokenGraphRes = adapter.graph({
    scope,
    brokenOnly: true,
    format: 'json',
  }) as {
    data?: {
      brokenEdges?: GraphEdgeSummary[]
      edges?: GraphEdgeSummary[]
    }
  }

  const orphansGraphRes = adapter.graph({
    scope,
    orphansOnly: true,
    format: 'json',
  }) as {
    data?: {
      orphans?: GraphNodeSummary[]
    }
  }

  const mergedIssues: MetaDiagnosticIssue[] = []
  const seenIssueKeys = new Set<string>()
  for (const iss of [
    ...(checkRes.data?.issues ?? []),
    ...(parityRes?.data?.issues ?? []),
  ]) {
    const key = `${iss.code}:${iss.filePath}:${iss.line ?? ''}:${iss.message}`
    if (seenIssueKeys.has(key)) continue
    seenIssueKeys.add(key)
    mergedIssues.push(iss)
  }
  const issues = mergedIssues
  const danglingSectionRefs: MetaDiagnosticIssue[] = []
  const schemaMismatches: MetaDiagnosticIssue[] = []
  const missingResourcePaths: MetaDiagnosticIssue[] = []
  const proseLinkParityIssues: MetaDiagnosticIssue[] = []
  const duplicateIdentities: MetaDiagnosticIssue[] = []
  const otherIssues: MetaDiagnosticIssue[] = []

  const failureCodesSet = new Set<string>()
  const diagnostics: string[] = []

  for (const iss of issues) {
    if (iss.severity === 'info') continue
    failureCodesSet.add(iss.code)
    diagnostics.push(
      `[meta check:${iss.severity}:${iss.code}] ${iss.filePath} ${iss.message}`.trim(),
    )
    if (iss.code === 'DANGLING_SECTION_REF') danglingSectionRefs.push(iss)
    else if (iss.code === 'SECTION_REF_SCHEMA_MISMATCH') schemaMismatches.push(iss)
    else if (
      iss.code === 'MISSING_RESOURCE_PATH' ||
      iss.code === 'RESOURCE_CASE_MISMATCH'
    ) {
      missingResourcePaths.push(iss)
    } else if (
      iss.code === 'PROSE_LINK_UNDECLARED' ||
      iss.code === 'ORPHAN_RESOURCE_REF' ||
      iss.code === 'markdown-local-links'
    ) {
      proseLinkParityIssues.push(iss)
    } else if (iss.code === 'DUPLICATE_META_IDENTITY') {
      duplicateIdentities.push(iss)
    } else {
      otherIssues.push(iss)
    }
  }

  const domainHookIssues: MissingLinkGateReport['domainHookIssues'][number][] = []
  for (const hook of checkRes.data?.domainHooks ?? []) {
    if (hook.json?.issues?.length) {
      for (const hIss of hook.json.issues) {
        failureCodesSet.add(hIss.code)
        diagnostics.push(
          `[domainHook:${hook.id}:${hIss.code}] ${hIss.filePath ?? ''} ${hIss.message}`.trim(),
        )
        domainHookIssues.push({
          hookId: hook.id,
          code: hIss.code,
          ...(hIss.entityId ? { entityId: hIss.entityId } : {}),
          ...(hIss.filePath ? { filePath: hIss.filePath } : {}),
          message: hIss.message,
        })
      }
    } else if (!hook.ok) {
      failureCodesSet.add('DOMAIN_HOOK_FAILED')
      diagnostics.push(
        `[domainHook:${hook.id}] exited ${hook.exitCode}: ${hook.stderr || hook.stdout || ''}`.trim(),
      )
      domainHookIssues.push({
        hookId: hook.id,
        code: 'DOMAIN_HOOK_FAILED',
        message: hook.stderr || hook.stdout || `exit=${hook.exitCode}`,
      })
    }
  }

  const brokenGraphEdges =
    brokenGraphRes.data?.brokenEdges ?? brokenGraphRes.data?.edges ?? []
  for (const e of brokenGraphEdges) {
    failureCodesSet.add('GRAPH_BROKEN_EDGE')
    diagnostics.push(
      `[meta graph:broken:${e.kind}] ${e.sourceIdentity ?? e.sourceFilePath}.${e.fieldPath ?? 'prose'} -> ${e.target}: ${e.brokenReason ?? 'broken'}`,
    )
  }

  const rawOrphans = orphansGraphRes.data?.orphans ?? []
  const rootObserverNodes: GraphNodeSummary[] = []
  const orphanNodes: GraphNodeSummary[] = []
  for (const o of rawOrphans) {
    if (
      o.outDegree > 0 &&
      isRootObserverRecipe(o.recipeId, extraRootObservers)
    ) {
      rootObserverNodes.push(o)
    } else {
      orphanNodes.push(o)
      failureCodesSet.add('GRAPH_ORPHAN_NODE')
      diagnostics.push(
        `[meta graph:orphan] ${o.identity ?? o.nodeId} (${o.recipeId ?? 'unknown'}) in ${o.filePath ?? 'docs'} has inDegree=${o.inDegree}, outDegree=${o.outDegree}`,
      )
    }
  }

  if (!checkRes.ok && diagnostics.length === 0) {
    failureCodesSet.add('META_CHECK_FAILED')
    diagnostics.push(checkRes.stderr || checkRes.stdout || 'meta check failed')
  }
  if (parityRes && !parityRes.ok && diagnostics.length === 0) {
    failureCodesSet.add('PROSE_LINK_PARITY_CHECK_FAILED')
    diagnostics.push(
      parityRes.stderr || parityRes.stdout || 'release-gate parity check failed',
    )
  }

  const passed =
    Boolean(checkRes.ok && checkRes.data?.valid !== false) &&
    Boolean(!parityRes || (parityRes.ok && parityRes.data?.valid !== false)) &&
    brokenGraphEdges.length === 0 &&
    orphanNodes.length === 0 &&
    domainHookIssues.length === 0

  return {
    passed,
    scannedFiles: checkRes.data?.scannedFiles ?? 0,
    registryChecked: checkRes.data?.registryChecked ?? 0,
    failureCodes: [...failureCodesSet],
    diagnostics,
    danglingSectionRefs,
    schemaMismatches,
    missingResourcePaths,
    proseLinkParityIssues,
    duplicateIdentities,
    domainHookIssues,
    brokenGraphEdges,
    orphanNodes,
    rootObserverNodes,
    otherIssues,
  }
}

export function formatMissingLinkRemediationFeedback(
  report: MissingLinkGateReport,
): string {
  const hints: string[] = []
  const codes = new Set(report.failureCodes)

  if (codes.has('DANGLING_SECTION_REF') || codes.has('GRAPH_BROKEN_EDGE')) {
    hints.push(
      '- [DANGLING_SECTION_REF] `section-ref` 필드(`fromNode`/`toNode`/`ownerNode`/`targetNodes`/`targetEdges`)가 가리키는 ID가 문서 내에 존재하지 않습니다. 대상 섹션 ID를 정확히 맞추거나 해당 섹션을 함께 작성하세요.',
    )
  }
  if (codes.has('SECTION_REF_SCHEMA_MISMATCH')) {
    hints.push(
      '- [SECTION_REF_SCHEMA_MISMATCH] 참조한 섹션 ID의 스키마 타입이 `targetSchemas` 허용 목록과 다릅니다(예: `ef-edge`가 `ef-evidence-binding`을 참조). 허용된 스키마 타입(`ef-node` 또는 `ef-store-fsm`)으로 수정하세요.',
    )
  }
  if (codes.has('MISSING_RESOURCE_PATH') || codes.has('RESOURCE_CASE_MISMATCH')) {
    hints.push(
      '- [MISSING_RESOURCE_PATH] `resource-path` 경로(`sourceDsl`/`sourceArtifact`)에 실제 파일이 없거나 대소문자가 다릅니다. 문서 위치 기준 상대 경로를 확인하세요.',
    )
  }
  if (codes.has('PROSE_LINK_UNDECLARED') || codes.has('ORPHAN_RESOURCE_REF')) {
    hints.push(
      '- [PROSE_LINK_PARITY] `ef-evidence-binding` 섹션은 YAML `sourceArtifact`와 본문 마크다운 링크(`[...](...)`)가 1:1로 일치해야 하며, 선언되지 않은 로컬 링크(예: `../README.md`)를 섹션 본문에 두면 안 됩니다.',
    )
  }
  if (codes.has('DUPLICATE_META_IDENTITY')) {
    hints.push(
      '- [DUPLICATE_META_IDENTITY] 동일한 `id`가 워크스페이스에 중복 선언되었습니다. 고유 ID를 사용하세요.',
    )
  }
  if (
    codes.has('EF_PORT_NAME_MISMATCH') ||
    codes.has('EF_UNWIRED_INPUT_PORT') ||
    codes.has('EF_DEAD_END_OUTPUT_PORT')
  ) {
    hints.push(
      '- [EF_PORT_WIRING] 모든 비-경계 `ef-node`의 `inPorts`/`outPorts`는 `ef-edge`의 `fromPort`/`toPort`와 정확히 일치하며 1개 이상의 인입/진출 간선으로 연결되어야 합니다.',
    )
  }
  if (
    codes.has('EF_UNREACHABLE_FSM_STATE') ||
    codes.has('EF_DEAD_END_FSM_SINK') ||
    codes.has('EF_UNRESOLVED_STORAGE_READ')
  ) {
    hints.push(
      '- [EF_FSM_STORE] FSM 레지스터(`storeKind: register`)의 모든 `states`는 `initialState`에서 `allowedTransitions`로 도달 가능해야 하고 비-종료 상태는 진출 전이가 필요합니다. `store`는 read 전 write 간선이 필요합니다.',
    )
  }
  if (codes.has('GRAPH_ORPHAN_NODE')) {
    hints.push(
      '- [GRAPH_ORPHAN_NODE] 연결되지 않은 고립 노드/섹션이 있습니다. `ef-edge` 및 `ef-evidence-binding.targetNodes`로 연결하세요.',
    )
  }
  if (codes.has('HEADING_TARGET_SHADOWS_YAML')) {
    hints.push(
      '- [HEADING_SHADOW] Layer 1.5 수집 헤딩(`#### 역할 요약`, `#### 전이 근거`, `#### 상태 불변식`, `#### 검증 시나리오`)이 매핑하는 YAML 키를 펜스 안에 중복 선언하지 마세요.',
    )
  }

  return [
    '## 미싱링크 및 규격 검증 실패 — 자동 복구 지침',
    ...hints,
    '',
    '### 상세 진단 로그',
    ...report.diagnostics.map((d) => `- ${d}`),
  ].join('\n')
}

export function inspectWorkspaceGraph(params: {
  readonly workspaceDir: string
  readonly docsSubdir?: string
  readonly profileRelPath?: string
}): {
  readonly graph: unknown
  readonly mermaid: string
  readonly missingLinkAudit: MissingLinkGateReport
} {
  const docsDir = join(params.workspaceDir, params.docsSubdir ?? 'docs')
  const profilePath = join(
    params.workspaceDir,
    params.profileRelPath ?? 'config/profile.json',
  )
  const schemasDir = join(params.workspaceDir, 'schemas')

  const baseArgs = [
    'graph',
    '--root',
    docsDir,
    ...(existsSync(schemasDir) ? ['--schemas-dir', schemasDir] : []),
    ...(existsSync(profilePath) ? ['--domain-profile', profilePath] : []),
  ]

  const graphRes = runPlatformMetaCli([...baseArgs, '--json'], params.workspaceDir)
  const mermaidRes = runPlatformMetaCli(
    [...baseArgs, '--format', 'mermaid'],
    params.workspaceDir,
  )
  const missingLinkAudit = evaluateMissingLinkGate(params)

  return {
    graph: graphRes.data ?? {},
    mermaid: mermaidRes.stdout.trim(),
    missingLinkAudit,
  }
}
