#!/usr/bin/env node
/**
 * T-01 Live 4-Domain Studio Authoring E2E Verification (`pnpm run ops:live:domains`).
 *
 * Boots an ephemeral Studio HTTP server (`port: 0`, `127.0.0.1`) for each of the 4 builtin
 * domains (`spec-ops`, `evidence-flow-graph`, `character-bible`, `agent-catalog`), runs a live
 * OpenAI `/v1/responses` (`cost-first`) authoring pass via `POST /api/studio/author/stream`,
 * verifies 5-gate / Missing-Link Gate pass (`passedAllGates: true`), completes HITL resume
 * with `commitToTarget: false`, verifies zero working-tree mutation (`git diff` + BLAKE3
 * `treeDigest`), and verifies Langfuse Cloud trace ingestion for every domain run.
 */

import { execFile } from 'node:child_process'
import { relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { scanWorkspace } from '../../../../packages/authoring-kit/src/scanner.js'
import { loadEvalEnvironment, summarizeEvalEnvironment } from '../src/env-loader.js'
import { initLangfuseTelemetry } from '../src/langfuse-telemetry.js'
import { createSlotFillingProcedureRuntime } from '../src/slot-filler-workflow.js'
import { startStudioHttpServer } from '../src/studio-server.js'
import { createSpecOpsStudioRuntime } from '../src/studio-workflows.js'
import {
  AGENT_CATALOG_DIR,
  CHARACTER_BIBLE_DIR,
  EVIDENCE_FLOW_GRAPH_DIR,
} from '../src/workspace-registry.js'
import { DEFAULT_SPEC_OPS_DIR } from '../src/recipe-studio.js'

const execFileAsync = promisify(execFile)

const EVALS_DIR = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(EVALS_DIR, '../../..')

interface DomainScenario {
  readonly workspace: 'spec-ops' | 'evidence-flow-graph' | 'character-bible' | 'agent-catalog'
  readonly workspaceDir: string
  readonly requestBody: Record<string, unknown>
  readonly expectedNewIds: readonly string[]
}

interface DomainCheckReport {
  readonly workspace: string
  readonly ok: boolean
  readonly durationMs: number
  readonly attempts: number
  readonly finalModel: string
  readonly passedAllGates: boolean
  readonly hitlStatus: string
  readonly traceId?: string
  readonly langfuseStatus: string
  readonly zeroPollution: boolean
  readonly detail: string
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

async function captureWorkspaceSnapshot(workspaceDir: string): Promise<{
  readonly gitDiff: string
  readonly gitStatus: string
  readonly treeDigest: string
}> {
  const relPath = relative(REPO_ROOT, workspaceDir)
  const [{ stdout: gitDiff }, { stdout: gitStatus }] = await Promise.all([
    execFileAsync('git', ['-C', REPO_ROOT, 'diff', '--', relPath], { encoding: 'utf8' }),
    execFileAsync('git', ['-C', REPO_ROOT, 'status', '--porcelain', '--', relPath], {
      encoding: 'utf8',
    }),
  ])
  const scan = scanWorkspace({ workspaceDir, noCache: true })
  return {
    gitDiff: gitDiff.trim(),
    gitStatus: gitStatus.trim(),
    treeDigest: scan.manifest.treeDigest,
  }
}

function parseUiMessageSse(sseText: string): Array<{
  readonly type: string
  readonly data?: Record<string, unknown>
  readonly errorText?: string
}> {
  return sseText
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice(6).trim())
    .filter((raw) => raw.length > 0 && raw !== '[DONE]')
    .map((raw) => JSON.parse(raw) as {
      type: string
      data?: Record<string, unknown>
      errorText?: string
    })
}

const DOMAIN_SCENARIOS: readonly DomainScenario[] = [
  {
    workspace: 'spec-ops',
    workspaceDir: DEFAULT_SPEC_OPS_DIR,
    requestBody: {
      workspace: 'spec-ops',
      caseId: 'case-01-api-spec-add',
      qualityMode: 'cost-first',
      maxRetries: 2,
    },
    expectedNewIds: ['IF-009'],
  },
  {
    workspace: 'evidence-flow-graph',
    workspaceDir: EVIDENCE_FLOW_GRAPH_DIR,
    requestBody: {
      workspace: 'evidence-flow-graph',
      qualityMode: 'cost-first',
      maxRetries: 2,
      recipeId: 'ef-evidence-binding',
      targetPaths: ['docs/flows/support-ticket-evidence.md'],
      prompt: [
        '`docs/flows/support-ticket-evidence.md`의 기존 Frontmatter와 기존 `EFB-SUPPORT-PURPOSE`, `EFB-SUPPORT-OBLIGATION` 섹션을 그대로 유지하면서, 파일 끝에 신규 런타임 관측 증거 바인딩 섹션 **`EFB-SUPPORT-RUNTIME-AUDIT`** 를 추가하세요.',
        '',
        '요구사항:',
        '- 헤딩: `### EFB-SUPPORT-RUNTIME-AUDIT — Chat Channel Runtime Conformance`',
        '- `yaml meta schema=ef-evidence-binding` 필드:',
        '  - `id: EFB-SUPPORT-RUNTIME-AUDIT`',
        '  - `bindingKind: runtime_observation`',
        '  - `targetNodes:` 배열에 `EFN-CHAT-AGENT`, `EFN-RESPONDER`',
        '  - `targetEdges:` 배열에 `EFE-CLS-TO-CHAT`, `EFE-CHAT-TO-RESP`',
        '  - `sourceArtifact: ../../specs/support-ticket-routing.flow`',
        '  - `assuranceLevel: record_verified`',
        '  - `verdict: pass`',
        '  - `status: active`',
        '- `proseLinkSync` 패리티(LINT-001/LINT-002): `yaml meta` 블록 바로 아래 산문 문단에 `[support-ticket-routing.flow](../../specs/support-ticket-routing.flow)` 상대 경로 마크다운 링크를 반드시 포함하세요.',
        '- Axis A 규칙: `#### 검증 시나리오` 아래에 `- chat-primary-latency-conformance`, `- responder-fan-in-delivery` 불릿 2개를 작성하고, `yaml meta` 안에는 `scenarios:` 키를 절대 넣지 마세요.',
        '- 반환 JSON `files`에는 `docs/flows/support-ticket-evidence.md` 전체 내용을 담으세요.',
      ].join('\n'),
    },
    expectedNewIds: ['EFB-SUPPORT-RUNTIME-AUDIT'],
  },
  {
    workspace: 'character-bible',
    workspaceDir: CHARACTER_BIBLE_DIR,
    requestBody: {
      workspace: 'character-bible',
      qualityMode: 'cost-first',
      maxRetries: 2,
      targetPaths: [
        'docs/characters/act1-cast.md',
        'docs/relations/act1-relations.md',
      ],
      prompt: [
        '기존 캐릭터(`CHAR-SERA`, `CHAR-KAEL`)와 관계(`REL-SERA-KAEL`) 및 Frontmatter를 그대로 유지하면서 신규 멘토 캐릭터와 관계 간선을 미싱링크 없이 추가하세요.',
        '',
        '1. `docs/characters/act1-cast.md` 끝에 신규 캐릭터 섹션 추가:',
        '   - 헤딩: `### CHAR-MIRA — Mira Thorne`',
        '   - `yaml meta schema=char-profile` 필드: `id: CHAR-MIRA`, `displayName: 미라 손`, `role: mentor`, `archetype: Exiled Archivist`, `faction: Archive Conclave`, `status: active`, `traits: [cautious, analytical]`',
        '   - Axis A 산문 헤딩 필수: `#### 성격 및 동기` 아래 1~2문장 산문 작성 (`yaml meta` 안에 `personalityMotivation` 키 절대 금지).',
        '',
        '2. `docs/relations/act1-relations.md` 끝에 신규 관계 간선 추가 (고립 노드 방지):',
        '   - 헤딩: `### REL-KAEL-MIRA — Kael & Mira Secret Debt`',
        '   - `yaml meta schema=char-relation` 필드: `id: REL-KAEL-MIRA`, `fromCharacter: CHAR-KAEL`, `toCharacter: CHAR-MIRA`, `relationKind: mentor-student`, `tension: medium`, `status: active`',
        '   - Axis A 산문 헤딩 필수: `#### 관계 서사` 아래 1~2문장 산문 작성 (`yaml meta` 안에 `relationNarrative` 키 절대 금지).',
        '',
        '3. 반환 JSON `files`에는 `docs/characters/act1-cast.md`와 `docs/relations/act1-relations.md` 두 파일의 전체 내용을 모두 포함하세요.',
      ].join('\n'),
    },
    expectedNewIds: ['CHAR-MIRA', 'REL-KAEL-MIRA'],
  },
  {
    workspace: 'agent-catalog',
    workspaceDir: AGENT_CATALOG_DIR,
    requestBody: {
      workspace: 'agent-catalog',
      qualityMode: 'cost-first',
      maxRetries: 2,
      targetPaths: [
        'docs/skills/architecture-skills.md',
        'docs/agents/architecture-reviewer.md',
      ],
      prompt: [
        '기존 `SKILL-CONTRACT-REVIEW`, `SKILL-DEPENDENCY-ANALYSIS`, `AGENT-ARCHITECTURE-REVIEWER`와 Frontmatter, `inputSchemaPath`, `outputSchemaPath`를 모두 그대로 유지하면서 신규 보안 감사 스킬을 추가하고 기존 에이전트에 연결하세요.',
        '',
        '1. `docs/skills/architecture-skills.md` 끝에 신규 스킬 섹션 추가:',
        '   - 헤딩: `### SKILL-SECURITY-AUDIT — 보안 경계 및 권한 감사`',
        '   - `yaml meta schema=skill-spec` 필드: `id: SKILL-SECURITY-AUDIT`, `name: 보안 경계 및 권한 감사`, `domain: architecture-governance`, `version: 1.0.0`, `status: active`, `requiredTools: [schema-validator]`',
        '   - Axis A 산문 헤딩 필수: `#### 수행 방법` (1~2문장 산문) 및 `#### 검증 기준` (불릿 2개). `yaml meta` 안에 `methodProse` 또는 `verificationProse` 키 절대 금지.',
        '',
        '2. `docs/agents/architecture-reviewer.md`의 `AGENT-ARCHITECTURE-REVIEWER` `skills:` 배열에 `SKILL-SECURITY-AUDIT`를 추가하여 고립 스킬이 없도록 연결하세요. 기존 `inputSchemaPath: ../../contracts/review-request.schema.json`, `outputSchemaPath: ../../contracts/review-result.schema.json`, `#### 역할 및 판단 기준`, `#### 금지 경계 및 승인 정책`은 그대로 유지하세요.',
        '',
        '3. 반환 JSON `files`에는 `docs/skills/architecture-skills.md`와 `docs/agents/architecture-reviewer.md` 두 파일의 전체 내용을 모두 포함하세요.',
      ].join('\n'),
    },
    expectedNewIds: ['SKILL-SECURITY-AUDIT'],
  },
]

async function main(): Promise<void> {
  const startedAtIso = new Date(Date.now() - 5_000).toISOString()
  const env = loadEvalEnvironment({ requireOpenAi: true })
  const safeEnv = summarizeEvalEnvironment(env)
  const telemetry = env.langfuse.enabled ? initLangfuseTelemetry(env) : undefined

  console.log(
    `[T-01] Starting 4-domain live Studio E2E (openai=${safeEnv.openaiBaseUrl}, langfuse=${safeEnv.langfuseEnabled ? safeEnv.langfuseBaseUrl : 'off'})`,
  )

  const reports: DomainCheckReport[] = []
  const collectedTraceIds: Array<{ readonly workspace: string; readonly traceId: string }> = []

  try {
    for (const scenario of DOMAIN_SCENARIOS) {
      const t0 = Date.now()
      const beforeSnap = await captureWorkspaceSnapshot(scenario.workspaceDir)

      const studioRuntime = createSpecOpsStudioRuntime({
        env,
        ...(telemetry ? { telemetry } : {}),
        defaultQualityMode: 'cost-first',
      })
      const procedureRuntime = createSlotFillingProcedureRuntime({
        env,
        ...(telemetry ? { telemetry } : {}),
        defaultQualityMode: 'cost-first',
        workspaceDirs: studioRuntime.getWorkspaceDirMap(),
      })

      const studioSrv = await startStudioHttpServer({
        port: 0,
        host: '127.0.0.1',
        runtime: studioRuntime,
        procedureRuntime,
      })

      try {
        // 1. Verify Studio health + workspace registration on ephemeral port
        const healthRes = await fetch(`${studioSrv.baseUrl}/api/studio/health`)
        assert(healthRes.status === 200, `[${scenario.workspace}] /health HTTP ${healthRes.status}`)
        const health = (await healthRes.json()) as { status: string; workspaces: string[] }
        assert(
          health.status === 'ok' && health.workspaces.includes(scenario.workspace),
          `[${scenario.workspace}] workspace missing from Studio health`,
        )

        // 2. Execute live OpenAI /v1/responses authoring via /api/studio/author/stream
        const streamRes = await fetch(`${studioSrv.baseUrl}/api/studio/author/stream`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(scenario.requestBody),
        })
        assert(
          streamRes.status === 200,
          `[${scenario.workspace}] /api/studio/author/stream HTTP ${streamRes.status}`,
        )
        const sseText = await streamRes.text()
        const chunks = parseUiMessageSse(sseText)

        const errChunk = chunks.find((c) => c.type === 'error')
        assert(
          !errChunk,
          `[${scenario.workspace}] stream emitted error: ${errChunk?.errorText ?? JSON.stringify(errChunk)}`,
        )

        const suspendChunk = chunks.find((c) => c.type === 'data-suspend')
        assert(
          suspendChunk?.data?.runId,
          `[${scenario.workspace}] did not reach HITL suspend (SSE tail: ${sseText.slice(-400)})`,
        )
        const runId = String(suspendChunk.data.runId)
        const payload = suspendChunk.data.suspendPayload as {
          passedAllGates?: boolean
          finalModel?: string
          langfuseTraceId?: string
          writtenFiles?: readonly string[]
          filePreviews?: readonly { path: string; content: string }[]
          attempts?: readonly {
            attempt: number
            modelUsed: string
            passed: boolean
            failureCodes: readonly string[]
            diagnostics: readonly string[]
          }[]
        }

        const attemptCount = payload?.attempts?.length ?? 0
        const finalModel = payload?.finalModel ?? 'unknown'
        const lastAttempt = payload?.attempts?.[attemptCount - 1]
        assert(
          payload?.passedAllGates === true,
          `[${scenario.workspace}] failed 5-gate after ${attemptCount} attempt(s) [${finalModel}]: codes=${JSON.stringify(lastAttempt?.failureCodes ?? [])} diag=${(lastAttempt?.diagnostics ?? []).slice(0, 3).join(' | ')}`,
        )
        assert(
          (payload.writtenFiles?.length ?? 0) > 0,
          `[${scenario.workspace}] no files written in staged workspace`,
        )

        const previewBlob = (payload.filePreviews ?? []).map((p) => p.content).join('\n')
        for (const expectedId of scenario.expectedNewIds) {
          assert(
            previewBlob.includes(expectedId),
            `[${scenario.workspace}] expected authored ID '${expectedId}' missing from filePreviews`,
          )
        }

        // 3. Inspect suspended run state before resume
        const inspectRes = await fetch(
          `${studioSrv.baseUrl}/api/studio/runs/${encodeURIComponent(runId)}`,
        )
        assert(inspectRes.status === 200, `[${scenario.workspace}] GET /runs/${runId} HTTP ${inspectRes.status}`)
        const inspected = (await inspectRes.json()) as { status: string; langfuseTraceId?: string }
        assert(
          inspected.status === 'suspended',
          `[${scenario.workspace}] expected suspended run status, got ${inspected.status}`,
        )

        // 4. Resume HITL with commitToTarget: false
        const resumeRes = await fetch(
          `${studioSrv.baseUrl}/api/studio/runs/${encodeURIComponent(runId)}/resume`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              approved: true,
              commitToTarget: false,
              reviewerNote: `T-01 live 4-domain verification (${scenario.workspace}, commitToTarget=false)`,
            }),
          },
        )
        assert(
          resumeRes.status === 200,
          `[${scenario.workspace}] POST /runs/${runId}/resume HTTP ${resumeRes.status}`,
        )
        const resumed = (await resumeRes.json()) as {
          status: string
          committedFiles?: readonly string[]
        }
        assert(
          resumed.status === 'completed',
          `[${scenario.workspace}] resume expected completed, got ${resumed.status}`,
        )
        assert(
          (resumed.committedFiles?.length ?? 0) === 0,
          `[${scenario.workspace}] commitToTarget=false unexpectedly committed files: ${JSON.stringify(resumed.committedFiles)}`,
        )

        // 5. Verify original domain working tree zero-pollution (git diff + git status + treeDigest)
        const afterSnap = await captureWorkspaceSnapshot(scenario.workspaceDir)
        const zeroPollution =
          afterSnap.gitDiff === beforeSnap.gitDiff &&
          afterSnap.gitDiff === '' &&
          afterSnap.gitStatus === beforeSnap.gitStatus &&
          afterSnap.treeDigest === beforeSnap.treeDigest
        assert(
          zeroPollution,
          `[${scenario.workspace}] original domain working tree mutated! diffLen=${afterSnap.gitDiff.length}, treeBefore=${beforeSnap.treeDigest}, treeAfter=${afterSnap.treeDigest}`,
        )

        const traceId = payload.langfuseTraceId ?? inspected.langfuseTraceId
        if (telemetry?.enabled) {
          assert(traceId && traceId.length > 0, `[${scenario.workspace}] missing langfuseTraceId`)
          collectedTraceIds.push({ workspace: scenario.workspace, traceId })
        }

        const durationMs = Date.now() - t0
        reports.push({
          workspace: scenario.workspace,
          ok: true,
          durationMs,
          attempts: attemptCount,
          finalModel,
          passedAllGates: true,
          hitlStatus: resumed.status,
          ...(traceId ? { traceId } : {}),
          langfuseStatus: telemetry?.enabled ? 'QUEUED' : 'DISABLED',
          zeroPollution: true,
          detail: `port=${new URL(studioSrv.baseUrl).port}, model=${finalModel}, attempts=${attemptCount}, files=[${payload.writtenFiles?.join(', ')}], treeDigest=UNCHANGED, gitDiff=0`,
        })
        console.log(
          `[PASS] (${durationMs}ms) ${scenario.workspace}: model=${finalModel} attempts=${attemptCount} gates=PASS HITL=completed gitDiff=0 trace=${traceId ? `${traceId.slice(0, 12)}..` : 'none'}`,
        )
      } catch (err) {
        const durationMs = Date.now() - t0
        const msg = err instanceof Error ? err.message : String(err)
        reports.push({
          workspace: scenario.workspace,
          ok: false,
          durationMs,
          attempts: 0,
          finalModel: 'unknown',
          passedAllGates: false,
          hitlStatus: 'failed',
          langfuseStatus: 'SKIPPED',
          zeroPollution: false,
          detail: msg,
        })
        console.error(`[FAIL] (${durationMs}ms) ${scenario.workspace}: ${msg}`)
      } finally {
        await studioSrv.close()
      }
    }

    // 6. Flush & verify Langfuse Cloud ingestion for every recorded domain traceId
    let langfuseAllVerified = !telemetry?.enabled
    if (telemetry?.enabled && collectedTraceIds.length > 0) {
      await telemetry.flushAndShutdown()
      const verifyResults: Array<{
        workspace: string
        traceId: string
        verified: boolean
        observations: number
        scores: number
      }> = []

      for (const entry of collectedTraceIds) {
        const verify = await telemetry.verifyCloudIngestion({
          fromStartTime: startedAtIso,
          expectedTraceIds: [entry.traceId],
          timeoutMs: 20_000,
        })
        verifyResults.push({
          workspace: entry.workspace,
          traceId: entry.traceId,
          verified: verify.verified,
          observations: verify.observationCount,
          scores: verify.scoreCount,
        })
        const idx = reports.findIndex((r) => r.workspace === entry.workspace)
        if (idx >= 0) {
          reports[idx] = {
            ...reports[idx]!,
            langfuseStatus: verify.verified
              ? `VERIFIED(obs=${verify.observationCount},scores=${verify.scoreCount})`
              : `PENDING(obs=${verify.observationCount},scores=${verify.scoreCount})`,
          }
        }
        console.log(
          `[LANGFUSE] ${entry.workspace}: ${verify.verified ? 'VERIFIED' : 'PENDING'} trace=${entry.traceId} obs=${verify.observationCount} scores=${verify.scoreCount}`,
        )
      }

      langfuseAllVerified = verifyResults.every((v) => v.verified)
      if (!langfuseAllVerified) {
        const unverified = verifyResults.filter((v) => !v.verified).map((v) => v.workspace)
        console.error(`[FAIL] Langfuse Cloud verification incomplete for: ${unverified.join(', ')}`)
      }
    }

    const failedDomains = reports.filter((r) => !r.ok)
    console.log('\n=== T-01 LIVE 4-DOMAIN STUDIO SUMMARY ===')
    for (const r of reports) {
      console.log(
        `  - ${r.workspace}: ${r.ok ? 'PASS' : 'FAIL'} | ${r.durationMs}ms | model=${r.finalModel} | attempts=${r.attempts} | gates=${r.passedAllGates ? 'PASS' : 'FAIL'} | hitl=${r.hitlStatus} | zeroPollution=${r.zeroPollution} | langfuse=${r.langfuseStatus}${r.traceId ? ` | traceId=${r.traceId}` : ''}`,
      )
      if (!r.ok) {
        console.log(`    error: ${r.detail}`)
      }
    }
    console.log(
      `=== RESULT: ${reports.length - failedDomains.length}/${reports.length} DOMAINS PASSED, LANGFUSE=${telemetry?.enabled ? (langfuseAllVerified ? 'ALL_VERIFIED' : 'INCOMPLETE') : 'DISABLED'} ===`,
    )

    if (failedDomains.length > 0 || !langfuseAllVerified) {
      process.exitCode = 1
    }
  } finally {
    // Ensure telemetry is closed if an unexpected error interrupted before flush
    if (telemetry?.enabled && collectedTraceIds.length === 0) {
      await telemetry.flushAndShutdown()
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err))
  process.exitCode = 1
})
