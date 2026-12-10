import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { AIMessage } from '@langchain/core/messages'
import { describe, expect, it } from 'vitest'
import { runAiSdkEvalSuite } from '../src/aisdk-runner.js'
import {
  DIVERSE_AUTHORING_CASES,
} from '../src/authoring-cases.js'
import { runDirectEvalSuite } from '../src/direct-runner.js'
import {
  loadEvalEnvironment,
  summarizeEvalEnvironment,
} from '../src/env-loader.js'
import { runLangChainEvalSuite } from '../src/langchain-runner.js'
import { runLangGraphEvalSuite } from '../src/langgraph-runner.js'
import {
  createHitlSpecAuthoringWorkflow,
  runMastraEvalSuite,
} from '../src/mastra-runner.js'
import {
  parseOmpJsonEventStream,
  probeOmpEnvironment,
  runOmpEvalSuite,
} from '../src/omp-runner.js'
import {
  mapEffortToOmpThinking,
  resolveOrchestrationLadder,
} from '../src/orchestration.js'
import {
  parseAuthorAiMessage,
  type MockModelInvoker,
} from '../src/shared-llm.js'

const SPEC_OPS_DIR = resolve(import.meta.dirname, '../../spec-ops')

function readSpecOps(relPath: string): string {
  return readFileSync(resolve(SPEC_OPS_DIR, relPath), 'utf8')
}

function insertBeforeBacklinks(markdown: string, addition: string): string {
  const idx = markdown.indexOf('\n---\n\n## Backlinks')
  if (idx >= 0) {
    return `${markdown.slice(0, idx)}\n${addition}${markdown.slice(idx)}`
  }
  return `${markdown.trimEnd()}\n\n${addition}\n`
}

const compliantMockInvoker: MockModelInvoker = async ({
  caseId,
  model,
}) => {
  const usage = {
    promptTokens: 1500,
    completionTokens: 400,
    reasoningTokens: model === 'gpt-6-luna' ? 0 : 40,
    totalTokens: model === 'gpt-6-luna' ? 1900 : 1940,
  }

  switch (caseId) {
    case 'case-01-api-spec-add': {
      const base = readSpecOps('docs/specs/authoring-interface-spec.md')
      const section = [
        '### IF-009 — 작성 스냅샷 내보내기',
        '',
        '```yaml meta schema=interface-spec',
        'id: IF-009',
        'operationId: exportAuthoringSnapshot',
        'errorContract: ApiEnvelope<500>',
        'designRationale: 대용량 작성 항목과 메타데이터를 단일 JSON 스냅샷으로 일관되게 내보냅니다.',
        'slaMs: 800',
        '```',
        '',
        '#### 검증 시나리오',
        '',
        '- happy-path',
        '- snapshot-export',
        '',
        '#### 검증 메모',
        '',
        '스냅샷 직렬화가 800ms SLA 이내에 완료되는지 검증합니다.',
      ].join('\n')
      return {
        summary: 'Added IF-009',
        files: [
          {
            path: 'docs/specs/authoring-interface-spec.md',
            content: insertBeforeBacklinks(base, section),
          },
        ],
        usage,
      }
    }

    case 'case-02-design-doc-and-hub': {
      const readme = readSpecOps('docs/README.md').replace(
        '1. **Design (개념 및 아키텍처)**: [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
        [
          '1. **Design (개념 및 아키텍처)**:',
          '   - [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
          '   - [Failover Policy Design](./design/failover-policy-design.md) — [[FailoverPolicyDesign]]',
        ].join('\n'),
      )
      return {
        summary: 'Added FailoverPolicyDesign and linked README',
        files: [
          {
            path: 'docs/design/failover-policy-design.md',
            content: [
              '---',
              'title: Failover Policy Design',
              '---',
              '',
              '# [[FailoverPolicyDesign]]',
              '',
              '`503` 장애 우회 정책과 재시도 경계 및 SLA 저하 임계치를 정의합니다.',
              '',
              '- [Protocol Transport Spec](../specs/protocol-transport-spec.md) — [[ProtocolTransportSpec]]',
              '- [Authoring Interface Spec](../specs/authoring-interface-spec.md) — [[AuthoringInterfaceSpec]]',
              '- [Spec Ops Hub](../README.md)',
            ].join('\n'),
          },
          { path: 'docs/README.md', content: readme },
        ],
        usage,
      }
    }

    case 'case-03-transport-spec-backlinks': {
      const base = readSpecOps('docs/specs/protocol-transport-spec.md')
      const section = [
        '### IF-010 — SSE 스트리밍 프로토콜 어댑터',
        '',
        '```yaml meta schema=interface-spec',
        'id: IF-010',
        'protocol: http-rest',
        'transportPolicy: swappable',
        'errorContract: StreamDisconnectError<503|504>',
        'designRationale: SSE 스트림 재연결과 타임아웃 한계를 단일 어댑터 계약으로 격리합니다.',
        'slaMs: 1200',
        '```',
        '',
        '#### 검증 시나리오',
        '',
        '- happy-path',
        '- stream-reconnect',
        '',
        '#### 검증 메모',
        '',
        '재연결 시 중복 이벤트 필터링과 1200ms SLA 준수를 확인합니다.',
      ].join('\n')
      return {
        summary: 'Added IF-010',
        files: [
          {
            path: 'docs/specs/protocol-transport-spec.md',
            content: insertBeforeBacklinks(base, section),
          },
        ],
        usage,
      }
    }

    case 'case-04-existing-spec-update': {
      const updated = readSpecOps('docs/specs/authoring-interface-spec.md')
        .replace(
          '### IF-004 — 규칙 기반 키 사전 채번\n\n```yaml meta schema=interface-spec\nid: IF-004\noperationId: allocateAuthoringKey\ntransportPolicy: zero-socket-capable\nerrorContract: ApiEnvelope<400|404>\ndesignRationale: 저장 전 미리보기·폼 자동 채움 단계에서 원자적 식별자 규칙에 맞는 후보 키를 즉시 발급합니다.\nslaMs: 200\n```\n\n#### 검증 시나리오\n\n- happy-path\n\n#### 검증 메모\n\n규칙 코드(`ATOMIC_NOTE` 등)와 다음 순번 키 문자열(`NOTE-xxxx`) 반환 형식을 검증합니다.',
          '### IF-004 — 규칙 기반 키 사전 채번\n\n```yaml meta schema=interface-spec\nid: IF-004\noperationId: allocateAuthoringKey\ntransportPolicy: zero-socket-capable\nerrorContract: ApiEnvelope<400|404>\ndesignRationale: 저장 전 미리보기·폼 자동 채움 단계에서 원자적 식별자 규칙에 맞는 후보 키를 즉시 발급합니다.\nslaMs: 120\n```\n\n#### 검증 시나리오\n\n- happy-path\n- rate-limit-burst\n\n#### 검증 메모\n\n규칙 코드(`ATOMIC_NOTE` 등)와 다음 순번 키 문자열(`NOTE-xxxx`) 반환 및 버스트 요청 시 120ms SLA 이행을 검증합니다.',
        )
      return {
        summary: 'Tightened IF-004 slaMs to 120 and added rate-limit-burst',
        files: [
          { path: 'docs/specs/authoring-interface-spec.md', content: updated },
        ],
        usage,
      }
    }

    case 'case-05-deprecate-and-supersede': {
      const base = readSpecOps('docs/specs/authoring-interface-spec.md').replace(
        '### IF-002 — 작성 항목 단건 조회\n\n```yaml meta schema=interface-spec\nid: IF-002\noperationId: getAuthoringItem\n',
        '### IF-002 — 작성 항목 단건 조회\n\n```yaml meta schema=interface-spec\nid: IF-002\nstatus: deprecated\noperationId: getAuthoringItem\n',
      )
      const if011 = [
        '### IF-011 — 작성 항목 단건 조회 v2',
        '',
        '```yaml meta schema=interface-spec',
        'id: IF-011',
        'operationId: getAuthoringItemV2',
        'status: active',
        'errorContract: ApiEnvelope<404|410|500>',
        'designRationale: 기존 v1(IF-002) 대비 410 Gone 및 ETag 조건부 조회를 지원하기 위해 도입합니다.',
        'slaMs: 180',
        '```',
        '',
        '#### 검증 시나리오',
        '',
        '- happy-path',
        '- legacy-410-migration',
        '',
        '#### 검증 메모',
        '',
        '은퇴한 [[AuthoringInterfaceSpec#IF-002]]를 대체하며 ETag 응답과 180ms SLA를 확인합니다.',
      ].join('\n')
      return {
        summary: 'Deprecated IF-002 and added IF-011',
        files: [
          {
            path: 'docs/specs/authoring-interface-spec.md',
            content: insertBeforeBacklinks(base, if011),
          },
        ],
        usage,
      }
    }

    case 'case-06-engineering-runbook': {
      const readme = readSpecOps('docs/README.md').replace(
        '3. **Engineering (일일 운영 런북 및 검증 절차)**: [Spec Pipeline Ops Runbook](./engineering/spec-pipeline-ops-runbook.md) — [[SpecPipelineOpsRunbook]]',
        [
          '3. **Engineering (일일 운영 런북 및 검증 절차)**:',
          '   - [Spec Pipeline Ops Runbook](./engineering/spec-pipeline-ops-runbook.md) — [[SpecPipelineOpsRunbook]]',
          '   - [Transport Chaos Testing](./engineering/transport-chaos-testing.md) — [[TransportChaosTesting]]',
        ].join('\n'),
      )
      return {
        summary: 'Created engineering chaos runbook',
        files: [
          {
            path: 'docs/engineering/transport-chaos-testing.md',
            content: [
              '---',
              'title: Transport Chaos Testing Runbook',
              '---',
              '',
              '# [[TransportChaosTesting]]',
              '',
              '`src/interface-registry.ts`의 503 장애 우회와 `PortableGraphNode` 인프로세스 폴백을 점검하는 카오스 테스트 런북입니다.',
              '',
              '```bash',
              'node --import tsx examples/authoring-oa-sdk/spec-ops/ops-pipeline.ts',
              '```',
              '',
              '- 전송 어댑터: [Protocol Transport Spec](../specs/protocol-transport-spec.md) — [[ProtocolTransportSpec#IF-007]]',
              '- 운영 런북: [Spec Pipeline Ops Runbook](./spec-pipeline-ops-runbook.md) — [[SpecPipelineOpsRunbook]]',
              '- 허브: [Spec Ops Hub](../README.md)',
            ].join('\n'),
          },
          { path: 'docs/README.md', content: readme },
        ],
        usage,
      }
    }

    case 'case-07-multi-doc-cross-ref': {
      const specBase = readSpecOps('docs/specs/authoring-interface-spec.md')
      const if012 = [
        '### IF-012 — 배치 문서 일괄 동기화',
        '',
        '```yaml meta schema=interface-spec',
        'id: IF-012',
        'operationId: batchSyncDocuments',
        'status: active',
        'protocol: hybrid',
        'transportPolicy: swappable',
        'errorContract: BatchSyncErrorEnvelope<207|500>',
        'designRationale: 다중 문서 일괄 동기화 시 207 부분 성공과 멱등 재시도 경계를 명세합니다.',
        'slaMs: 2500',
        '```',
        '',
        '#### 검증 시나리오',
        '',
        '- happy-path',
        '- partial-batch-retry',
        '',
        '#### 검증 메모',
        '',
        '배치 부분 실패 시 멱등 키 기반 재시도와 2500ms SLA를 확인합니다.',
      ].join('\n')
      const readme = readSpecOps('docs/README.md').replace(
        '1. **Design (개념 및 아키텍처)**: [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
        [
          '1. **Design (개념 및 아키텍처)**:',
          '   - [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
          '   - [Batch Sync Architecture](./design/batch-sync-architecture.md) — [[BatchSyncArchitecture]]',
        ].join('\n'),
      )
      return {
        summary: 'Coordinated 3-file batch sync authoring',
        files: [
          {
            path: 'docs/specs/authoring-interface-spec.md',
            content: insertBeforeBacklinks(specBase, if012),
          },
          {
            path: 'docs/design/batch-sync-architecture.md',
            content: [
              '---',
              'title: Batch Sync Architecture',
              '---',
              '',
              '# [[BatchSyncArchitecture]]',
              '',
              '다중 문서 일괄 동기화 흐름과 부분 실패 복구 경계를 정의합니다.',
              '',
              '- API 계약: [Authoring Interface Spec](../specs/authoring-interface-spec.md) — [[AuthoringInterfaceSpec#IF-012]]',
              '- 전송 어댑터: [Protocol Transport Spec](../specs/protocol-transport-spec.md) — [[ProtocolTransportSpec]]',
              '- 허브: [Spec Ops Hub](../README.md)',
            ].join('\n'),
          },
          { path: 'docs/README.md', content: readme },
        ],
        usage,
      }
    }

    case 'case-08-dirty-doc-remediation': {
      const readme = readSpecOps('docs/README.md').replace(
        '1. **Design (개념 및 아키텍처)**: [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
        [
          '1. **Design (개념 및 아키텍처)**:',
          '   - [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
          '   - [Cache Invalidation Design](./design/cache-invalidation-design.md) — [[CacheInvalidationDesign]]',
        ].join('\n'),
      )
      return {
        summary: 'Cleaned hygiene violation, unbackticked README link, and removed duplicate scenarios key from IF-005',
        files: [
          {
            path: 'docs/design/cache-invalidation-design.md',
            content: [
              '---',
              'title: Cache Invalidation Design',
              '---',
              '',
              '# [[CacheInvalidationDesign]]',
              '',
              '캐시 무효화 계층은 저장소 추상화 경계와 이벤트 전파 정책을 따릅니다.',
              '',
              '- 관련 스펙: [Authoring Interface Spec](../specs/authoring-interface-spec.md) — [[AuthoringInterfaceSpec]]',
              '- 허브: [Spec Ops Hub](../README.md)',
            ].join('\n'),
          },
          { path: 'docs/README.md', content: readme },
          {
            path: 'docs/specs/authoring-interface-spec.md',
            content: readSpecOps('docs/specs/authoring-interface-spec.md'),
          },
        ],
        usage,
      }
    }

    default:
      throw new Error(`Unexpected caseId: ${caseId}`)
  }
}

describe('Spec-Ops LangChain & LangGraph 8-Case Evaluation Harness', () => {
  it('passes all 8 diverse cases 100% first-shot in LangChain runner with compliant outputs', async () => {
    const report = await runLangChainEvalSuite({
      mockInvoker: compliantMockInvoker,
      routingMode: 'tiered',
      qualityMode: 'balanced',
      runs: 1,
      maxRetries: 1,
      label: 'offline-lc-8cases',
    })

    expect(DIVERSE_AUTHORING_CASES).toHaveLength(8)
    expect(report.framework).toBe('langchain')
    expect(report.totalTrials).toBe(8)
    expect(report.firstShotPassed).toBe(8)
    expect(report.firstShotPassRate).toBe(100)
    expect(report.finalPassRate).toBe(100)
    expect(report.escalations).toBe(0)
    expect(report.failureCodeCounts).toEqual({})
    expect(report.totalPromptTokens).toBe(12_000)
    expect(report.totalCompletionTokens).toBe(3_200)
  })

  it('passes all 8 diverse cases 100% first-shot in LangGraph StateGraph runner', async () => {
    const report = await runLangGraphEvalSuite({
      mockInvoker: compliantMockInvoker,
      routingMode: 'tiered',
      qualityMode: 'balanced',
      runs: 1,
      maxRetries: 1,
      label: 'offline-lg-8cases',
    })

    expect(report.framework).toBe('langgraph')
    expect(report.totalTrials).toBe(8)
    expect(report.firstShotPassed).toBe(8)
    expect(report.firstShotPassRate).toBe(100)
    expect(report.finalPassRate).toBe(100)
    expect(report.escalations).toBe(0)
    expect(report.failureCodeCounts).toEqual({})
    expect(report.callsByModel['gpt-6-luna']).toBe(5)
    expect(report.callsByModel['gpt-6.1-terra']).toBe(1)
    expect(report.callsByModel['gpt-6.2-sol']).toBe(2)
  })

  it('loops conditionally in LangGraph and auto-escalates Luna -> Terra on gate failure with remediation hints', async () => {
    let sawLunaChecklist = false

    const flakyCostFirstInvoker: MockModelInvoker = async (params) => {
      if (params.attempt === 1) {
        expect(params.model).toBe('gpt-6-luna')
        expect(params.reasoningEffort).toBe('none')
        if (params.caseId === 'case-02-design-doc-and-hub') {
          return {
            files: [
              {
                path: 'docs/design/failover-policy-design.md',
                content:
                  '---\ntitle: Failover\n---\n\n# [[FailoverPolicyDesign]]\n\nFailover concept.\n',
              },
              {
                path: 'docs/README.md',
                content: readSpecOps('docs/README.md'),
              },
            ],
          }
        }
        // case-08 attempt 1 forgets to clean IF-005 scenarios shadow
        return {
          files: [
            {
              path: 'docs/design/cache-invalidation-design.md',
              content:
                '---\ntitle: Cache\n---\n\n# [[CacheInvalidationDesign]]\n\n개념 문서.\n\n- [Authoring Interface Spec](../specs/authoring-interface-spec.md)\n- [Spec Ops Hub](../README.md)\n',
            },
            {
              path: 'docs/README.md',
              content: readSpecOps('docs/README.md').replace(
                '1. **Design (개념 및 아키텍처)**: [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
                '1. **Design (개념 및 아키텍처)**: [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]] · [Cache Invalidation Design](./design/cache-invalidation-design.md) — [[CacheInvalidationDesign]]',
              ),
            },
          ],
        }
      }

      // Attempt 2 must escalate to gpt-6.1-terra with effort=medium and include remediation Checklist
      expect(params.model).toBe('gpt-6.1-terra')
      expect(params.reasoningEffort).toBe('medium')
      const lastMsgText = String(params.messages[params.messages.length - 1]?.content ?? '')
      if (lastMsgText.includes('Checklist')) {
        sawLunaChecklist = true
      }
      return compliantMockInvoker(params)
    }

    const report = await runLangGraphEvalSuite({
      mockInvoker: flakyCostFirstInvoker,
      routingMode: 'tiered',
      qualityMode: 'cost-first',
      caseIds: ['case-02-design-doc-and-hub', 'case-08-dirty-doc-remediation'],
      runs: 1,
      maxRetries: 2,
      label: 'offline-lg-escalation',
    })

    expect(report.totalTrials).toBe(2)
    expect(report.firstShotPassed).toBe(0)
    expect(report.finalPassed).toBe(2)
    expect(report.finalPassRate).toBe(100)
    expect(report.escalations).toBe(2)
    expect(report.callsByModel['gpt-6-luna']).toBe(2)
    expect(report.callsByModel['gpt-6.1-terra']).toBe(2)
    expect(report.failureCodeCounts.UNUSED_DOC).toBe(1)
    expect(report.failureCodeCounts.HEADING_TARGET_SHADOWS_YAML).toBe(1)
    expect(sawLunaChecklist).toBe(true)
  })

  it('parses JSON outputs with embedded Markdown yaml meta fences without splitting on inner backticks', async () => {
    const payload = JSON.stringify({
      summary: 'Added IF-009',
      files: [
        {
          path: 'docs/specs/authoring-interface-spec.md',
          content: [
            '# [[AuthoringInterfaceSpec]]',
            '',
            '### IF-009 — Demo',
            '',
            '```yaml meta schema=interface-spec',
            'id: IF-009',
            '```',
          ].join('\n'),
        },
      ],
    })
    const parsed = await parseAuthorAiMessage(new AIMessage(payload))
    expect(parsed.summary).toBe('Added IF-009')
    expect(parsed.files[0]?.content).toContain('```yaml meta schema=interface-spec')
  })

  it('resolves local OpenAI & Langfuse env safely without leaking secret keys in summaries', () => {
    const env = loadEvalEnvironment({ requireOpenAi: false })
    const summary = summarizeEvalEnvironment(env)
    const serialized = JSON.stringify(summary)

    expect(summary.openaiBaseUrl).toMatch(/^https?:\/\//)
    expect(serialized).not.toContain('sk-lf-')
    expect(serialized).not.toContain('pk-lf-')
    expect(serialized).not.toContain('sk-proj-')
    if (env.langfuse.enabled) {
      expect(summary.langfuseEnabled).toBe(true)
      expect(summary.langfuseBaseUrl).toMatch(/^https:\/\//)
    }
  })

  it('passes all 8 diverse cases in omp runner using google-ai-ultra Gemini OAuth ladder & handles escalation', async () => {
    expect(mapEffortToOmpThinking('gemini-3.5-flash-lite', 'none')).toBe('minimal')
    expect(mapEffortToOmpThinking('gemini-4-carbon', 'none')).toBe('low')
    expect(mapEffortToOmpThinking('gpt-6-luna', 'none')).toBe('off')

    const hybridTier1 = resolveOrchestrationLadder({
      stage: 'routine-spec-edit',
      criticality: 'standard',
      providerProfile: 'hybrid-openai-gemini',
    })
    expect(hybridTier1.steps[0]?.model).toBe('gpt-6-luna')
    expect(hybridTier1.steps[1]?.provider).toBe('google-ai-ultra')
    expect(hybridTier1.steps[1]?.model).toBe('gemini-4-carbon')
    expect(hybridTier1.steps[2]?.model).toBe('gpt-6.2-sol')

    const report = await runOmpEvalSuite({
      mockInvoker: compliantMockInvoker,
      routingMode: 'tiered',
      qualityMode: 'balanced',
      providerProfile: 'omp-gemini-oauth',
      runs: 1,
      maxRetries: 1,
      label: 'offline-omp-8cases',
    })

    expect(report.framework).toBe('omp')
    expect(report.totalTrials).toBe(8)
    expect(report.firstShotPassRate).toBe(100)
    expect(report.callsByModel['google-ai-ultra/gemini-3.5-flash-lite']).toBe(5)
    expect(report.callsByModel['google-ai-ultra/gemini-4-carbon']).toBe(1)
    expect(report.callsByModel['google-ai-ultra/gemini-4-hydrogen']).toBe(2)

    // Escalation test in omp:attempt 1 fails with UNUSED_DOC -> escalates flash-lite -> carbon
    const flakyOmp: MockModelInvoker = async (params) => {
      if (params.attempt === 1) {
        return {
          files: [
            {
              path: 'docs/design/failover-policy-design.md',
              content: '---\ntitle: Failover\n---\n\n# [[FailoverPolicyDesign]]\n\nFailover concept.\n',
            },
            {
              path: 'docs/README.md',
              content: readSpecOps('docs/README.md'),
            },
          ],
        }
      }
      expect(params.provider).toBe('google-ai-ultra')
      expect(params.model).toBe('gemini-4-carbon')
      return compliantMockInvoker(params)
    }

    const escReport = await runOmpEvalSuite({
      mockInvoker: flakyOmp,
      routingMode: 'tiered',
      qualityMode: 'cost-first',
      providerProfile: 'omp-gemini-oauth',
      caseIds: ['case-02-design-doc-and-hub'],
      runs: 1,
      maxRetries: 2,
      label: 'offline-omp-escalation',
    })
    expect(escReport.escalations).toBe(1)
    expect(escReport.firstShotPassed).toBe(0)
    expect(escReport.finalPassed).toBe(1)

    const ndjson = [
      JSON.stringify({ type: 'session_start' }),
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '{"summary":"ok","files":[]}' }],
          usage: { input: 100, output: 20, totalTokens: 120 },
        },
      }),
    ].join('\n')
    const parsedOmp = parseOmpJsonEventStream(ndjson)
    expect(parsedOmp.rawText).toBe('{"summary":"ok","files":[]}')
    expect(parsedOmp.usage?.totalTokens).toBe(120)

    const probe = probeOmpEnvironment()
    expect(probe.googleOAuthProvider).toBe('google-ai-ultra')
    expect(probe.googleOAuthModels).toContain('gemini-3.5-flash-lite')
    expect(probe.googleOAuthModels).toContain('gemini-4-carbon')
    expect(probe.googleOAuthModels).toContain('gemini-4-hydrogen')
  })

  it('passes all 8 diverse cases in direct & Vercel AI SDK v7 runners apples-to-apples', async () => {
    const directReport = await runDirectEvalSuite({
      mockInvoker: compliantMockInvoker,
      routingMode: 'tiered',
      qualityMode: 'balanced',
      runs: 1,
      maxRetries: 1,
      label: 'offline-direct-8cases',
    })
    expect(directReport.framework).toBe('direct')
    expect(directReport.totalTrials).toBe(8)
    expect(directReport.firstShotPassRate).toBe(100)

    const aiSdkReport = await runAiSdkEvalSuite({
      mockInvoker: compliantMockInvoker,
      routingMode: 'tiered',
      qualityMode: 'balanced',
      runs: 1,
      maxRetries: 1,
      label: 'offline-aisdk-8cases',
    })
    expect(aiSdkReport.framework).toBe('ai-sdk')
    expect(aiSdkReport.totalTrials).toBe(8)
    expect(aiSdkReport.firstShotPassRate).toBe(100)
  })

  it('passes all 8 cases in Mastra workflow, escalates dountil loop, and supports HITL suspend/resume', async () => {
    const mastraReport = await runMastraEvalSuite({
      mockInvoker: compliantMockInvoker,
      routingMode: 'tiered',
      qualityMode: 'balanced',
      runs: 1,
      maxRetries: 1,
      label: 'offline-mastra-8cases',
    })
    expect(mastraReport.framework).toBe('mastra')
    expect(mastraReport.totalTrials).toBe(8)
    expect(mastraReport.firstShotPassRate).toBe(100)
    expect(mastraReport.finalPassRate).toBe(100)
    expect(mastraReport.callsByModel['gpt-6-luna']).toBe(5)
    expect(mastraReport.callsByModel['gpt-6.1-terra']).toBe(1)
    expect(mastraReport.callsByModel['gpt-6.2-sol']).toBe(2)

    // Escalation via Mastra .dountil loop
    let sawChecklist = false
    const flakyMastra: MockModelInvoker = async (params) => {
      if (params.attempt === 1) {
        return {
          files: [
            {
              path: 'docs/design/failover-policy-design.md',
              content: '---\ntitle: Failover\n---\n\n# [[FailoverPolicyDesign]]\n\nFailover.\n',
            },
            { path: 'docs/README.md', content: readSpecOps('docs/README.md') },
          ],
        }
      }
      expect(params.model).toBe('gpt-6.1-terra')
      const lastMsg = String(params.messages[params.messages.length - 1]?.content ?? '')
      if (lastMsg.includes('Checklist')) sawChecklist = true
      return compliantMockInvoker(params)
    }

    const esc = await runMastraEvalSuite({
      mockInvoker: flakyMastra,
      routingMode: 'tiered',
      qualityMode: 'cost-first',
      caseIds: ['case-02-design-doc-and-hub'],
      runs: 1,
      maxRetries: 2,
      label: 'offline-mastra-esc',
    })
    expect(esc.escalations).toBe(1)
    expect(esc.finalPassed).toBe(1)
    expect(sawChecklist).toBe(true)

    // Mastra native HITL suspend/resume editorial approval gate
    const { workflow, editorialApprovalStep } = createHitlSpecAuthoringWorkflow({
      invoker: compliantMockInvoker,
      caseId: 'case-01-api-spec-add',
      model: 'gpt-6-luna',
    })
    const run = await workflow.createRun()
    const suspended = await run.start({ inputData: { promptHint: 'review IF-009' } })
    expect(suspended.status).toBe('suspended')

    const resumed = await run.resume({
      step: editorialApprovalStep,
      resumeData: { approved: true, reviewerNote: 'LGTM after 4-gate check' },
    })
    expect(resumed.status).toBe('success')
    if (resumed.status === 'success') {
      expect(resumed.result.approved).toBe(true)
      expect(resumed.result.passedAllGates).toBe(true)
      expect(resumed.result.reviewerNote).toBe('LGTM after 4-gate check')
    }
  })
})
