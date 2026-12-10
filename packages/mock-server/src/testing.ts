/**
 * 테스트 헬퍼 — mock server와 함께 사용하는 유틸리티
 *
 * 사용 예시:
 *   const server = createNodeMockServer(spec, { port: 0 })
 *   await server.start()
 *   const client = createTestClient(server)
 *   const res = await client.get('/users')
 *   expect(res.status).toBe(200)
 *   expect(res.json.items).toHaveLength(1)
 */

import type { NodeMockServer } from './adapters/node-http.js'
import type { CallbackObserver, CallbackPostAttempt } from './core/callbacks.js'

export type TestResponse = {
  status: number
  headers: Record<string, string>
  body: string
  json: unknown
  ok: boolean
}

export type TestClient = {
  get(path: string, options?: RequestOptions): Promise<TestResponse>
  post(path: string, body?: unknown, options?: RequestOptions): Promise<TestResponse>
  put(path: string, body?: unknown, options?: RequestOptions): Promise<TestResponse>
  patch(path: string, body?: unknown, options?: RequestOptions): Promise<TestResponse>
  delete(path: string, options?: RequestOptions): Promise<TestResponse>
}

type RequestOptions = {
  headers?: Record<string, string>
  query?: Record<string, string | number>
}

/**
 * mock server에 대한 typed test client를 생성합니다.
 * fetch 래핑 + 응답 파싱 + 편의 메서드 제공.
 */
export function createTestClient(server: NodeMockServer): TestClient {
  async function request(method: string, path: string, body?: unknown, options?: RequestOptions): Promise<TestResponse> {
    const url = new URL(path, server.url)
    if (options?.query) {
      for (const [k, v] of Object.entries(options.query)) {
        url.searchParams.set(k, String(v))
      }
    }

    const headers: Record<string, string> = { ...options?.headers }
    if (body !== undefined && !headers['content-type']) {
      headers['content-type'] = 'application/json'
    }

    const init: RequestInit = { method, headers }
    if (body !== undefined) init.body = JSON.stringify(body)
    const res = await fetch(url.toString(), init)

    const text = await res.text()
    let json: unknown = null
    try { json = JSON.parse(text) } catch { /* text response */ }

    const responseHeaders: Record<string, string> = {}
    res.headers.forEach((v, k) => { responseHeaders[k] = v })

    return {
      status: res.status,
      headers: responseHeaders,
      body: text,
      json,
      ok: res.ok,
    }
  }

  return {
    get: (path, opts) => request('GET', path, undefined, opts),
    post: (path, body, opts) => request('POST', path, body, opts),
    put: (path, body, opts) => request('PUT', path, body, opts),
    patch: (path, body, opts) => request('PATCH', path, body, opts),
    delete: (path, opts) => request('DELETE', path, undefined, opts),
  }
}

/**
 * Spec coverage 추적기.
 * onRequest 훅을 통해 어떤 오퍼레이션이 호출되었는지 추적.
 */
export type CoverageTracker = {
  /** 호출된 operationId 목록 */
  readonly called: ReadonlySet<string>
  /** 호출되지 않은 operationId 목록 */
  uncalled(allOperationIds: string[]): string[]
  /** 커버리지 비율 (0~1) */
  coverage(allOperationIds: string[]): number
  /** onRequest 훅 (mock server 옵션에 전달) */
  onRequest: (info: { operationId?: string }) => void
  /** 리셋 */
  reset(): void
}

export function createCoverageTracker(): CoverageTracker {
  const called = new Set<string>()

  return {
    get called() { return called as ReadonlySet<string> },
    uncalled(all) { return all.filter(id => !called.has(id)) },
    coverage(all) { return all.length === 0 ? 1 : called.size / all.length },
    onRequest(info) { if (info.operationId) called.add(info.operationId) },
    reset() { called.clear() },
  }
}

/**
 * Callback POST attempt tracker for tests that assert simulated outbound webhooks.
 */
export type CallbackTracker = {
  readonly attempts: readonly CallbackPostAttempt[]
  onCallback: CallbackObserver
  reset(): void
}

export function createCallbackTracker(): CallbackTracker {
  const attempts: CallbackPostAttempt[] = []

  return {
    get attempts() { return attempts },
    onCallback(attempt) { attempts.push(attempt) },
    reset() { attempts.length = 0 },
  }
}

export interface ScenarioMatrixCase<TClient> {
  id: string
  name?: string
  run(client: TClient): Promise<void> | void
}

export interface ScenarioMatrixTarget<TClient> {
  name: string
  createClient(): TClient | Promise<TClient>
  beforeAll?: () => Promise<void> | void
  afterAll?: () => Promise<void> | void
  beforeEach?: (scenarioId: string) => Promise<void> | void
  afterEach?: (scenarioId: string) => Promise<void> | void
}

export interface ScenarioMatrixCaseResult {
  id: string
  ok: boolean
  durationMs: number
  error?: string
}

export interface ScenarioMatrixTargetResult {
  name: string
  passed: number
  failed: number
  results: ScenarioMatrixCaseResult[]
}

export interface ScenarioMatrixResult {
  ok: boolean
  targets: ScenarioMatrixTargetResult[]
}

/**
 * Executes an identical set of typed client test scenarios across multiple protocol
 * targets (e.g., 0-socket `createFetchMockHandler`, in-process `PortableGraphNode.fetch`,
 * and real HTTP `createNodeMockServer`) and aggregates per-target parity results.
 */
export async function runScenarioMatrix<TClient>(options: {
  targets: readonly ScenarioMatrixTarget<TClient>[]
  cases: readonly ScenarioMatrixCase<TClient>[]
}): Promise<ScenarioMatrixResult> {
  const targetResults: ScenarioMatrixTargetResult[] = []

  for (const target of options.targets) {
    const caseResults: ScenarioMatrixCaseResult[] = []
    let passed = 0
    let failed = 0

    try {
      await target.beforeAll?.()
      for (const testCase of options.cases) {
        const startedAt = Date.now()
        try {
          await target.beforeEach?.(testCase.id)
          const client = await target.createClient()
          await testCase.run(client)
          passed += 1
          caseResults.push({
            id: testCase.id,
            ok: true,
            durationMs: Math.max(0, Date.now() - startedAt),
          })
        } catch (err) {
          failed += 1
          caseResults.push({
            id: testCase.id,
            ok: false,
            durationMs: Math.max(0, Date.now() - startedAt),
            error: err instanceof Error ? err.message : String(err),
          })
        } finally {
          await target.afterEach?.(testCase.id)
        }
      }
    } finally {
      await target.afterAll?.()
    }

    targetResults.push({
      name: target.name,
      passed,
      failed,
      results: caseResults,
    })
  }

  return {
    ok: targetResults.every((t) => t.failed === 0),
    targets: targetResults,
  }
}
