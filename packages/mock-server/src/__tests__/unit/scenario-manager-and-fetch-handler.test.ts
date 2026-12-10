import { describe, expect, it } from 'vitest'
import type { OasDocument } from '@oa-sdk/parser'
import {
  createCoverageTracker,
  createFetchMockHandler,
  createScenarioManager,
  runScenarioMatrix,
  type TestScenarioDefinition,
} from '../../index.js'

const TEST_SPEC: OasDocument = {
  openapi: '3.1.0',
  info: { title: 'ScenarioTestApi', version: '1.0.0' },
  paths: {
    '/items': {
      get: {
        operationId: 'listItems',
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['items'],
                  properties: {
                    items: { type: 'array', items: { type: 'string' } },
                  },
                },
                example: { items: ['default-1'] },
              },
            },
          },
        },
      },
      post: {
        operationId: 'saveItem',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['title'],
                properties: { title: { type: 'string' } },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'saved',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'title'],
                  properties: {
                    id: { type: 'string' },
                    title: { type: 'string' },
                  },
                },
              },
            },
          },
          '409': {
            description: 'conflict',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['error'],
                  properties: { error: { type: 'string' } },
                },
              },
            },
          },
          '422': {
            description: 'invalid',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['error'],
                  properties: { error: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    },
  },
}

const SCENARIOS: readonly TestScenarioDefinition[] = [
  {
    id: 'happy-path',
    rules: [
      {
        operationId: 'saveItem',
        response: (ctx) => {
          const body = (ctx.parts.body ?? {}) as { title?: string }
          return {
            status: 200,
            body: { id: 'saved-1', title: body.title ?? 'untitled' },
          }
        },
      },
    ],
  },
  {
    id: 'retry-recovery',
    rules: [
      {
        operationId: 'saveItem',
        sequence: [
          { status: 422, body: { error: '필수 항목 누락' } },
          { status: 409, body: { error: '중복 제목 — 수정 필요' } },
          { status: 200, body: { id: 'saved-after-fix', title: '수정됨' } },
        ],
      },
    ],
  },
]

describe('ScenarioManager, createFetchMockHandler, and runScenarioMatrix', () => {
  it('switches scenarios at runtime and executes multi-step sequence with 0 sockets', async () => {
    const tracker = createCoverageTracker()
    const mock = createFetchMockHandler(TEST_SPEC, {
      scenarios: SCENARIOS,
      initialScenario: 'happy-path',
      onRequest: tracker.onRequest,
    })

    // Happy path
    const happyRes = await mock.fetch(
      new Request('http://mock.local/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '첫 문서' }),
      }),
    )
    expect(happyRes.status).toBe(200)
    expect(await happyRes.json()).toEqual({ id: 'saved-1', title: '첫 문서' })

    // Switch to retry-recovery sequence (422 -> 409 -> 200)
    mock.scenarioManager?.use('retry-recovery')
    const r1 = await mock.fetch(
      new Request('http://mock.local/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'step1' }),
      }),
    )
    expect(r1.status).toBe(422)

    const r2 = await mock.fetch(
      new Request('http://mock.local/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'step2' }),
      }),
    )
    expect(r2.status).toBe(409)

    const r3 = await mock.fetch(
      new Request('http://mock.local/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'step3' }),
      }),
    )
    expect(r3.status).toBe(200)
    expect(await r3.json()).toEqual({ id: 'saved-after-fix', title: '수정됨' })

    expect(mock.scenarioManager?.getCallCount('saveItem')).toBe(3)
    expect(tracker.called.has('saveItem')).toBe(true)

    // Built-in OpenAPI schema validation triggers 422 before plugin when required body field is missing
    const invalidRes = await mock.fetch(
      new Request('http://mock.local/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
    )
    expect(invalidRes.status).toBe(422)
  })

  it('supports createScenarioManager independently and runs cross-target scenario matrix', async () => {
    const standalone = createScenarioManager({ scenarios: SCENARIOS, initialScenario: 'happy-path' })
    expect(standalone.list()).toHaveLength(2)
    expect(standalone.getActive()?.id).toBe('happy-path')
    standalone.use('retry-recovery')
    expect(standalone.getActive()?.id).toBe('retry-recovery')

    const matrix = await runScenarioMatrix({
      targets: [
        {
          name: 'mock-a',
          createClient: () => {
            const mock = createFetchMockHandler(TEST_SPEC, { scenarios: SCENARIOS })
            return {
              getList: async () => (await (await mock.fetch(new Request('http://mock.local/items'))).json()) as { items: string[] },
              save: async (title: string) =>
                mock.fetch(
                  new Request('http://mock.local/items', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ title }),
                  }),
                ),
            }
          },
        },
        {
          name: 'mock-b',
          createClient: () => ({
            getList: async () => ({ items: ['b-1'] }),
            save: async (title: string) =>
              new Response(JSON.stringify({ id: 'b', title }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
          }),
        },
      ],
      cases: [
        {
          id: 'list',
          run: async (client) => {
            const data = await client.getList()
            expect(Array.isArray(data.items)).toBe(true)
          },
        },
        {
          id: 'save',
          run: async (client) => {
            const res = await client.save('매트릭스 테스트')
            expect(res.status).toBe(200)
          },
        },
      ],
    })

    expect(matrix.ok).toBe(true)
    expect(matrix.targets).toHaveLength(2)
    expect(matrix.targets.every((t) => t.passed === 2 && t.failed === 0)).toBe(true)
  })
})
