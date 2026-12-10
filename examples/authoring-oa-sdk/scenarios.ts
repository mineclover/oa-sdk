import type { TestScenarioDefinition } from '../../packages/mock-server/src/index.js'

/**
 * Reusable declarative test scenarios shared across 0-socket fetch mock,
 * Node HTTP mock server, and live bun-graph-db verification.
 */
export const AUTHORING_TEST_SCENARIOS: readonly TestScenarioDefinition[] = [
  {
    id: 'happy-path',
    name: '정상 자동 채번 + 저장',
    tags: ['smoke', 'authoring'],
    rules: [
      {
        operationId: 'getAuthoringCatalog',
        response: {
          status: 200,
          body: {
            success: true,
            data: {
              tables: [
                {
                  id: 'tbl-atomic-notes',
                  identifier: 'atomic_notes',
                  description: '원자 메모 카드',
                  keyRule: {
                    ruleCode: 'ATOMIC_NOTE',
                    archetype: 'ATOMIC',
                    prefix: 'NOTE',
                    targetField: 'note_code',
                    checkDigit: 'NONE',
                  },
                  columns: [
                    {
                      identifier: 'kind',
                      name: '메모 성격',
                      role: 'category',
                      isRequired: true,
                      enumValues: ['회의메모', '아이디어', '트러블슈팅', '회고'],
                      isKeyField: false,
                    },
                    {
                      identifier: 'topic_id',
                      name: '연결된 주제',
                      role: 'reference',
                      isRequired: true,
                      referenceTarget: 'note_topics',
                      referenceOptions: [{ id: 'topic-mock-1', label: 'TOP-001 · 백엔드 아키텍처' }],
                      isKeyField: false,
                    },
                    {
                      identifier: 'tags',
                      name: '태그',
                      role: 'tag',
                      isRequired: true,
                      isKeyField: false,
                    },
                  ],
                  itemCount: 0,
                },
              ],
              items: [],
              syncCapabilities: {
                canWriteMarkdownFiles: false,
                canExportXlsx: false,
                canSyncGoogleSheets: false,
              },
            },
          },
        },
      },
      {
        operationId: 'verifyAuthoringKey',
        response: (ctx) => {
          const reqBody = (ctx.parts.body ?? {}) as { key?: string }
          const key = reqBody.key ?? ''
          if (key.includes('SLOT') || key.includes('EP')) {
            return {
              status: 200,
              body: {
                success: true,
                data: {
                  valid: false,
                  key,
                  ruleCode: 'ATOMIC_NOTE',
                  issues: [
                    {
                      code: 'ATOMIC_POSITIONAL_KEY_POLLUTION',
                      severity: 'error',
                      message: 'Atomic key cannot contain positional tokens',
                    },
                  ],
                },
              },
            }
          }
          return {
            status: 200,
            body: {
              success: true,
              data: { valid: true, key, ruleCode: 'ATOMIC_NOTE', issues: [] },
            },
          }
        },
      },
      {
        operationId: 'saveAuthoringItem',
        response: (ctx) => {
          const reqBody = (ctx.parts.body ?? {}) as {
            tableIdentifier?: string
            code?: string
            title?: string
            summary?: string
            markdownBody?: string
            attributes?: Record<string, unknown>
          }
          const attrs = reqBody.attributes ?? {}
          if (
            reqBody.tableIdentifier === 'atomic_notes' &&
            (!attrs.kind || !attrs.topic_id || !attrs.tags)
          ) {
            return {
              status: 422,
              body: {
                success: false,
                error:
                  '필수 입력 항목이 비어 있습니다: 메모 성격(kind), 연결된 주제(topic_id), 태그 (쉼표 구분)(tags)',
                code: 'VALIDATION_ERROR',
                details: {
                  validationErrors: [
                    { field: 'attributes.kind', attribute: 'kind', code: 'required' },
                    { field: 'attributes.topic_id', attribute: 'topic_id', code: 'required' },
                    { field: 'attributes.tags', attribute: 'tags', code: 'required' },
                  ],
                },
                errors: [],
              },
            }
          }
          const isAuto = !reqBody.code || reqBody.code === 'AUTO'
          const code = isAuto ? 'NOTE-0001' : reqBody.code
          return {
            status: 200,
            body: {
              success: true,
              data: {
                item: {
                  id: 'mock-node-1',
                  tableId: 'tbl-atomic-notes',
                  tableIdentifier: reqBody.tableIdentifier ?? 'atomic_notes',
                  code,
                  title: reqBody.title ?? '제목 없음',
                  summary: reqBody.summary ?? reqBody.title ?? '요약',
                  markdownBody: reqBody.markdownBody ?? '',
                  attributes: { ...attrs, note_code: code },
                  links: {},
                  createdAt: '2026-12-09T00:00:00.000Z',
                  updatedAt: '2026-12-09T00:00:00.000Z',
                },
                autoAllocated: isAuto,
              },
            },
          }
        },
      },
    ],
  },
  {
    id: 'validation-422-recovery',
    name: '1차 필수값 누락 422 -> 수정 후 2차 저장 200 복구 시퀀스',
    tags: ['validation', 'feedback'],
    rules: [
      {
        operationId: 'saveAuthoringItem',
        sequence: [
          {
            status: 422,
            body: {
              success: false,
              error: '필수 입력 항목이 비어 있습니다: 메모 성격(kind)',
              code: 'VALIDATION_ERROR',
              details: {
                validationErrors: [
                  {
                    field: 'attributes.kind',
                    attribute: 'kind',
                    code: 'required',
                    message: '메모 성격 (kind) 항목을 입력해주세요.',
                  },
                ],
              },
              errors: [],
            },
          },
          {
            status: 200,
            body: {
              success: true,
              data: {
                item: {
                  id: 'mock-node-recovered',
                  tableId: 'tbl-atomic-notes',
                  tableIdentifier: 'atomic_notes',
                  code: 'NOTE-0002',
                  title: '복구된 노트',
                  summary: '복구됨',
                  markdownBody: '## 본문',
                  attributes: { kind: '트러블슈팅', tags: 'recovered' },
                  links: {},
                  createdAt: '2026-12-09T00:00:00.000Z',
                  updatedAt: '2026-12-09T00:00:00.000Z',
                },
                autoAllocated: true,
              },
            },
          },
        ],
      },
    ],
  },
  {
    id: 'fault-503-failover',
    name: '주 전송 503 장애 주입 → 자동 폴백 복구',
    tags: ['fault', 'failover'],
    rules: [
      {
        operationId: 'getAuthoringCatalog',
        response: {
          status: 503,
          body: {
            success: false,
            code: 'UPSTREAM_UNAVAILABLE',
            error: 'Primary transport unavailable (503 fault injection)',
          },
        },
      },
      {
        operationId: 'saveAuthoringItem',
        response: {
          status: 503,
          body: {
            success: false,
            code: 'UPSTREAM_UNAVAILABLE',
            error: 'Primary transport unavailable (503 fault injection)',
          },
        },
      },
    ],
  },
]
