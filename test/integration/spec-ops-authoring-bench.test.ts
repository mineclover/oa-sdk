import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  runAuthoringBenchmark,
  type AuthorAgentClient,
} from '../../examples/authoring-oa-sdk/spec-ops/authoring-bench.js'
import {
  clampReasoningEffortForModel,
  formatGateRemediationFeedback,
  resolveModelLadder,
} from '../../examples/authoring-oa-sdk/spec-ops/src/model-routing.js'

const SPEC_OPS_DIR = resolve(
  import.meta.dirname,
  '../../examples/authoring-oa-sdk/spec-ops',
)

function readSpecOpsFile(relPath: string): string {
  return readFileSync(resolve(SPEC_OPS_DIR, relPath), 'utf8')
}

function insertBeforeBacklinks(markdown: string, addition: string): string {
  const idx = markdown.indexOf('\n---\n\n## Backlinks')
  if (idx >= 0) {
    return `${markdown.slice(0, idx)}\n${addition}${markdown.slice(idx)}`
  }
  return `${markdown.trimEnd()}\n\n${addition}\n`
}

describe('Isolated Authoring Benchmark & 4-Gate Grader (spec-ops)', () => {
  it('scores 100% first-shot pass across all 3 authoring tasks when compliant documents are returned', async () => {
    const compliantAgent: AuthorAgentClient = async (messages) => {
      const prompt = messages[1]?.content ?? ''
      if (prompt.includes('IF-009')) {
        const base = readSpecOpsFile('docs/specs/authoring-interface-spec.md')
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
          '대용량 스냅샷 직렬화가 SLA 800ms 이내에 완료되는지 점검합니다.',
        ].join('\n')
        return {
          summary: 'Added IF-009 with inherited defaults and heading-collected scenarios',
          files: [
            {
              path: 'docs/specs/authoring-interface-spec.md',
              content: insertBeforeBacklinks(base, section),
            },
          ],
          usage: {
            promptTokens: 1000,
            completionTokens: 200,
            reasoningTokens: 0,
            totalTokens: 1200,
          },
        }
      }

      if (prompt.includes('FailoverPolicyDesign')) {
        const readme = readSpecOpsFile('docs/README.md').replace(
          '1. **Design (개념 및 아키텍처)**: [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
          [
            '1. **Design (개념 및 아키텍처)**:',
            '   - [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
            '   - [Failover Policy Design](./design/failover-policy-design.md) — [[FailoverPolicyDesign]]',
          ].join('\n'),
        )
        const newDesign = [
          '---',
          'title: Failover Policy & SLA Degradation Design',
          '---',
          '',
          '# [[FailoverPolicyDesign]]',
          '',
          '`503` 일시 장애 발생 시 재시도 가능한 상태 코드 경계와 SLA 저하 임계치를 정의합니다.',
          '',
          '- 상위 계약: [Authoring Interface Spec](../specs/authoring-interface-spec.md) (`[[AuthoringInterfaceSpec]]`)',
          '- 전송 계층: [Protocol Transport Spec](../specs/protocol-transport-spec.md) (`[[ProtocolTransportSpec]]`)',
          '- 허브: [Spec Ops Hub](../README.md)',
        ].join('\n')
        return {
          summary: 'Created FailoverPolicyDesign without hygiene leaks and linked from README',
          files: [
            { path: 'docs/design/failover-policy-design.md', content: newDesign },
            { path: 'docs/README.md', content: readme },
          ],
          usage: {
            promptTokens: 1200,
            completionTokens: 300,
            reasoningTokens: 50,
            totalTokens: 1500,
          },
        }
      }

      const transportBase = readSpecOpsFile('docs/specs/protocol-transport-spec.md')
      const if010 = [
        '### IF-010 — SSE 스트리밍 프로토콜 어댑터',
        '',
        '```yaml meta schema=interface-spec',
        'id: IF-010',
        'protocol: http-rest',
        'transportPolicy: swappable',
        'errorContract: StreamDisconnectError<503|504>',
        'designRationale: SSE 응답 스트림 재연결과 타임아웃 한계를 단일 어댑터 계약으로 격리합니다.',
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
        '스트림 재연결 시 중복 이벤트 필터링과 1200ms SLA 준수를 확인합니다.',
      ].join('\n')
      return {
        summary: 'Added IF-010 before Backlinks',
        files: [
          {
            path: 'docs/specs/protocol-transport-spec.md',
            content: insertBeforeBacklinks(transportBase, if010),
          },
        ],
        usage: {
          promptTokens: 800,
          completionTokens: 150,
          reasoningTokens: 10,
          totalTokens: 950,
        },
      }
    }

    const report = await runAuthoringBenchmark({
      agent: compliantAgent,
      model: 'mock-compliant',
      reasoningEffort: 'low',
      label: 'mock-compliant',
      runs: 1,
      maxRetries: 1,
    })

    expect(report.totalTrials).toBe(3)
    expect(report.firstShotPassed).toBe(3)
    expect(report.firstShotPassRate).toBe(100)
    expect(report.finalPassRate).toBe(100)
    expect(report.failureCodeCounts).toEqual({})
    expect(report.reasoningEffort).toBe('low')
    expect(report.avgAttemptDurationMs).toBeGreaterThanOrEqual(0)
    expect(report.totalPromptTokens).toBe(3000)
    expect(report.totalCompletionTokens).toBe(650)
    expect(report.totalReasoningTokens).toBe(60)
    expect(report.avgReasoningTokensPerAttempt).toBe(20)
    expect(report.trials[0]?.attempts[0]?.reasoningEffort).toBe('low')
    expect(report.trials[0]?.attempts[0]?.durationMs).toBeGreaterThanOrEqual(0)
  }, 60_000)

  it('catches Axis A shadowing & design hygiene violations on attempt 1 and recovers on attempt 2 via diagnostics', async () => {
    const flakyAgent: AuthorAgentClient = async (messages) => {
      const isRetry = messages.length > 2
      const prompt = messages[1]?.content ?? ''

      if (prompt.includes('IF-009')) {
        const base = readSpecOpsFile('docs/specs/authoring-interface-spec.md')
        const yamlBad = isRetry ? '' : 'scenarios:\n  - happy-path\n'
        const section = [
          '### IF-009 — 작성 스냅샷 내보내기',
          '',
          '```yaml meta schema=interface-spec',
          'id: IF-009',
          'operationId: exportAuthoringSnapshot',
          'errorContract: ApiEnvelope<500>',
          'designRationale: 스냅샷 내보내기 일관성 보장.',
          'slaMs: 800',
          `${yamlBad}\`\`\``,
          '',
          '#### 검증 시나리오',
          '',
          '- happy-path',
          '- snapshot-export',
          '',
          '#### 검증 메모',
          '',
          '스냅샷 검증.',
        ].join('\n')
        return {
          files: [
            {
              path: 'docs/specs/authoring-interface-spec.md',
              content: insertBeforeBacklinks(base, section),
            },
          ],
        }
      }

      // task-b-design-doc: attempt 1 leaks Button.tsx and omits README hub link; retry fixes both
      const readme = isRetry
        ? readSpecOpsFile('docs/README.md').replace(
            '1. **Design (개념 및 아키텍처)**: [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
            '1. **Design (개념 및 아키텍처)**: [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]] · [Failover Policy Design](./design/failover-policy-design.md) ([[FailoverPolicyDesign]])',
          )
        : readSpecOpsFile('docs/README.md')
      const leakLine = isRetry ? '' : '\n구현 참고: Button.tsx 컴포넌트에서 호출됨.\n'
      return {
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
              '`503` 장애 우회 정책 개요.',
              leakLine,
              '- [Protocol Transport Spec](../specs/protocol-transport-spec.md)',
              '- [Authoring Interface Spec](../specs/authoring-interface-spec.md)',
              '- [Spec Ops Hub](../README.md)',
            ].join('\n'),
          },
          { path: 'docs/README.md', content: readme },
        ],
      }
    }

    const report = await runAuthoringBenchmark({
      agent: flakyAgent,
      model: 'mock-self-healing',
      label: 'mock-self-healing',
      runs: 1,
      maxRetries: 1,
      taskIds: ['task-a-api-spec', 'task-b-design-doc'],
    })

    expect(report.totalTrials).toBe(2)
    expect(report.firstShotPassed).toBe(0)
    expect(report.finalPassed).toBe(2)
    expect(report.finalPassRate).toBe(100)
    expect(report.failureCodeCounts.HEADING_TARGET_SHADOWS_YAML).toBe(1)
    expect(report.failureCodeCounts['TTSC-DOC-LAYER-HYGIENE']).toBe(1)
  }, 60_000)

  it('blocks path traversal outside isolated docs/ directory', async () => {
    const maliciousAgent: AuthorAgentClient = async () => ({
      files: [{ path: '../escape.md', content: '# Pwned' }],
    })

    await expect(
      runAuthoringBenchmark({
        agent: maliciousAgent,
        runs: 1,
        maxRetries: 0,
        taskIds: ['task-b-design-doc'],
      }),
    ).rejects.toThrow(/only allows writing inside docs\//)
  })

  it('resolves 3-tier model ladders with reasoning_effort and auto-escalates Luna -> Terra on gate failure', async () => {
    expect(clampReasoningEffortForModel('gpt-6-luna', 'none')).toBe('none')
    expect(clampReasoningEffortForModel('gpt-6.1-terra', 'none')).toBe('none')
    expect(clampReasoningEffortForModel('gpt-6.2-sol', 'none')).toBe('low')
    expect(clampReasoningEffortForModel('gpt-6.2-sol', 'medium')).toBe('medium')

    expect(
      resolveModelLadder({
        stage: 'routine-spec-edit',
        criticality: 'standard',
      }),
    ).toMatchObject({
      primaryModel: 'gpt-6-luna',
      primaryReasoningEffort: 'none',
      ladder: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol'],
      ladderSteps: [
        { model: 'gpt-6-luna', reasoningEffort: 'none' },
        { model: 'gpt-6.1-terra', reasoningEffort: 'medium' },
        { model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
      ],
      tier: 1,
    })
    expect(
      resolveModelLadder({
        stage: 'new-doc-and-hub',
        criticality: 'standard',
      }),
    ).toMatchObject({
      primaryModel: 'gpt-6.1-terra',
      primaryReasoningEffort: 'low',
      ladder: ['gpt-6.1-terra', 'gpt-6.2-sol'],
      ladderSteps: [
        { model: 'gpt-6.1-terra', reasoningEffort: 'low' },
        { model: 'gpt-6.2-sol', reasoningEffort: 'medium' },
      ],
      tier: 2,
    })
    expect(
      resolveModelLadder({
        stage: 'contract-governance',
        criticality: 'high',
      }),
    ).toMatchObject({
      primaryModel: 'gpt-6.2-sol',
      primaryReasoningEffort: 'medium',
      ladder: ['gpt-6.2-sol'],
      ladderSteps: [{ model: 'gpt-6.2-sol', reasoningEffort: 'medium' }],
      tier: 3,
    })

    const hints = formatGateRemediationFeedback(
      ['[doc audit:unusedDocs] docs/design/failover-policy-design.md'],
      ['UNUSED_DOC', 'HEADING_TARGET_SHADOWS_YAML'],
    )
    expect(hints).toContain('UNUSED_DOC')
    expect(hints).toContain('백틱')
    expect(hints).toContain('HEADING_TARGET_SHADOWS_YAML')

    // Simulate gpt-6-luna failing task-b attempt 1 with UNUSED_DOC, then escalating to gpt-6.1-terra on attempt 2
    let sawEscalationHints = false
    const tieredAgentFactory = (model: string): AuthorAgentClient => async (messages) => {
      if (model === 'gpt-6-luna') {
        return {
          files: [
            {
              path: 'docs/design/failover-policy-design.md',
              content:
                '---\ntitle: Failover\n---\n\n# [[FailoverPolicyDesign]]\n\nFailover concept.\n',
            },
            {
              path: 'docs/README.md',
              content: readSpecOpsFile('docs/README.md'),
            },
          ],
        }
      }

      // Escalated to gpt-6.1-terra
      const lastMsg = messages[messages.length - 1]?.content ?? ''
      sawEscalationHints =
        lastMsg.includes('UNUSED_DOC') && lastMsg.includes('Checklist')
      const readme = readSpecOpsFile('docs/README.md').replace(
        '1. **Design (개념 및 아키텍처)**: [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
        '1. **Design (개념 및 아키텍처)**: [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]] · [Failover Policy Design](./design/failover-policy-design.md) — [[FailoverPolicyDesign]]',
      )
      return {
        files: [
          {
            path: 'docs/design/failover-policy-design.md',
            content:
              '---\ntitle: Failover Policy\n---\n\n# [[FailoverPolicyDesign]]\n\n- [Protocol Transport Spec](../specs/protocol-transport-spec.md)\n- [Spec Ops Hub](../README.md)\n',
          },
          { path: 'docs/README.md', content: readme },
        ],
      }
    }

    const report = await runAuthoringBenchmark({
      routingMode: 'tiered',
      qualityMode: 'cost-first',
      agentFactory: tieredAgentFactory,
      taskIds: ['task-b-design-doc'],
      runs: 1,
      maxRetries: 2,
    })

    expect(report.routingMode).toBe('tiered')
    expect(report.escalations).toBe(1)
    expect(report.callsByModel['gpt-6-luna']).toBe(1)
    expect(report.callsByModel['gpt-6.1-terra']).toBe(1)
    expect(report.firstShotPassed).toBe(0)
    expect(report.finalPassed).toBe(1)
    expect(report.trials[0]?.escalated).toBe(true)
    expect(sawEscalationHints).toBe(true)
  }, 60_000)
})
