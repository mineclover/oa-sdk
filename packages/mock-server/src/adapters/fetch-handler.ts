import {
  assertParsedDocumentComplete,
  isParsedDocument,
  matchRoute,
  parseDocument,
  resolveServerUrl,
  type HttpMethod,
  type MatchResult,
  type OasDocument,
  type OperationEntry,
  type RouteIndex,
} from '@oa-sdk/parser/browser'
import { serializeResponseBody } from '../core/body-serialization.js'
import type { CallbackObserver, CallbackPostAttempt } from '../core/callbacks.js'
import { handleRouteRequest, RouteResponses } from '../core/handler.js'
import type { MockPlugin } from '../core/plugin.js'
import { assertValidRequestSchemas } from '../core/request-validator.js'
import { filterRouteIndex, type RouteFilter } from '../core/route-filter.js'
import { isStreamingContentType } from '../core/stream.js'
import { isXmlMediaType } from '../core/xml.js'
import {
  inMemoryStorePlugin,
  type InMemoryStoreOptions,
} from '../plugins/in-memory-store.js'
import {
  createScenarioManager,
  type ScenarioManager,
  type TestScenarioDefinition,
} from '../plugins/scenario-manager.js'
import type { OverrideResponse } from './node-http.js'

export type FetchMockHandlerOptions = {
  /** Observation hook invoked for each matched request. */
  onRequest?: (info: {
    method: string
    path: string
    operationId?: string
  }) => void
  /** Optional route filter. */
  include?: RouteFilter
  /** Compile request schemas eagerly (default: `true`). */
  validateRequestSchemas?: boolean
  /** Callback simulation observer. */
  onCallback?: CallbackObserver
  /** Additional plugins executed alongside scenario/stateful plugins. */
  plugins?: MockPlugin[]
  /** Stateful in-memory collection CRUD store. */
  stateful?: boolean | InMemoryStoreOptions
  /** Built-in declarative test scenarios wired via ScenarioManager. */
  scenarios?: readonly TestScenarioDefinition[] | undefined
  /** Initial active scenario ID (`null` disables initial scenario). */
  initialScenario?: string | null | undefined
}

export type FetchMockHandler = {
  fetch(request: Request): Promise<Response>
  override(operationId: string, response: OverrideResponse): void
  clearOverride(operationId: string): void
  clearOverrides(): void
  reset(): void
  readonly scenarioManager?: ScenarioManager
}

type ParsedRequestBody = { body: unknown; parseError?: 'invalid-json' }

function extractPathname(url: string): string {
  try {
    return new URL(url).pathname.replace(/\/$/, '')
  } catch {
    return url.replace(/\/$/, '')
  }
}

function stripBasePath(pathname: string, basePath: string): string {
  if (
    basePath &&
    (pathname === basePath || pathname.startsWith(`${basePath}/`))
  ) {
    return pathname.slice(basePath.length) || '/'
  }
  return pathname
}

function extractRawQueryString(url: string): string | undefined {
  const question = url.indexOf('?')
  if (question === -1) return undefined
  const hash = url.indexOf('#', question + 1)
  return url.slice(question + 1, hash === -1 ? undefined : hash)
}

function mergeWebhookRoutes(
  routes: RouteIndex,
  webhooks: OperationEntry[],
): RouteIndex {
  if (webhooks.length === 0) return routes
  const merged: RouteIndex = new Map(routes)
  for (const op of webhooks) {
    let methodMap = merged.get(op.openApiPath)
    if (!methodMap) {
      methodMap = new Map()
      merged.set(op.openApiPath, methodMap)
    }
    methodMap.set(op.method, op)
  }
  return merged
}

// OpenAPI request-body JSON Schema validation runs in `handleParsedRequest` via AJV.
// This boundary parser guarantees decoded request JSON is non-undefined before entering routing.
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

function toAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError')
  }
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

function appendRecordParam(
  target: Record<string, string | string[]>,
  key: string,
  value: string,
): void {
  const existing = Object.hasOwn(target, key) ? target[key] : undefined
  const next =
    existing !== undefined
      ? Array.isArray(existing)
        ? [...existing, value]
        : [existing, value]
      : value
  Object.defineProperty(target, key, {
    value: next,
    writable: true,
    enumerable: true,
    configurable: true,
  })
}

const ParsedFetchJsonBodyValidator = {
  parse(value: unknown): unknown {
    if (value === undefined) {
      throw new Error('Decoded JSON body was unexpectedly undefined')
    }
    return value
  },
}

async function parseFetchBody(
  request: Request,
  contentType: string | undefined,
): Promise<ParsedRequestBody> {
  const ct = contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (ct === 'application/json' || ct.endsWith('+json')) {
    const raw = await request.text()
    if (!raw.trim()) return { body: undefined }
    try {
      return { body: ParsedFetchJsonBodyValidator.parse(JSON.parse(raw)) }
    } catch {
      return { body: undefined, parseError: 'invalid-json' }
    }
  }
  if (ct === 'application/x-www-form-urlencoded') {
    try {
      const formData = await request.formData()
      const obj: Record<string, string | string[]> = {}
      for (const [k, v] of formData.entries()) {
        if (typeof v !== 'string') continue
        appendRecordParam(obj, k, v)
      }
      return { body: obj }
    } catch {
      return { body: undefined }
    }
  }
  if (isXmlMediaType(ct) || ct.startsWith('text/')) {
    try {
      return { body: await request.text() }
    } catch {
      return { body: undefined }
    }
  }
  try {
    const text = await request.text()
    return { body: text.length > 0 ? text : undefined }
  } catch {
    return { body: undefined }
  }
}

async function notifyCallbackAttempts(
  attempts: readonly CallbackPostAttempt[],
  observer: CallbackObserver | undefined,
): Promise<void> {
  if (!observer) return
  for (const attempt of attempts) {
    await observer(attempt)
  }
}

function toResponseHeaders(
  headers: Record<string, string | number>,
  extra?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    out[k] = String(v)
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      out[k] = v
    }
  }
  return out
}

/**
 * Browser-safe zero-socket OpenAPI mock adapter speaking standard Web Fetch `Request` -> `Response`.
 * Can be plugged directly into `@oa-sdk/client`'s `createInProcessFetchTransport(mock.fetch)`.
 */
export function createFetchMockHandler(
  spec: OasDocument | Record<string, unknown>,
  options: FetchMockHandlerOptions = {},
): FetchMockHandler {
  const scenarioManager =
    options.scenarios !== undefined
      ? createScenarioManager({
          scenarios: options.scenarios,
          initialScenario: options.initialScenario,
        })
      : undefined

  const configuredPlugins: MockPlugin[] = []
  if (scenarioManager) {
    configuredPlugins.push(scenarioManager.plugin)
  }
  configuredPlugins.push(...(options.plugins ?? []))
  if (
    options.stateful &&
    !configuredPlugins.some((p) => p.name === 'in-memory-store')
  ) {
    configuredPlugins.push(
      inMemoryStorePlugin(
        typeof options.stateful === 'object' ? options.stateful : undefined,
      ),
    )
  }

  const parsed = isParsedDocument(spec)
    ? spec
    : parseDocument(spec as OasDocument)
  assertParsedDocumentComplete(parsed, '@oa-sdk/mock-server createFetchMockHandler')
  const mergedRoutes = mergeWebhookRoutes(parsed.routes, parsed.webhooks)
  const index = filterRouteIndex(mergedRoutes, options.include)
  if (options.validateRequestSchemas !== false) {
    assertValidRequestSchemas(index)
  }

  const server = parsed.servers[0]
  const basePath = server ? extractPathname(resolveServerUrl(server)) : ''

  const compiledRoutes = new Map<OperationEntry, RouteResponses>()
  for (const [, methodMap] of index) {
    for (const [, entry] of methodMap) {
      compiledRoutes.set(entry, new RouteResponses(entry.responses))
    }
  }

  const overrides = new Map<string, OverrideResponse>()

  return {
    ...(scenarioManager ? { scenarioManager } : {}),
    async fetch(request: Request): Promise<Response> {
      if (request.signal?.aborted) {
        throw toAbortError(request.signal)
      }
      const parsedUrl = new URL(request.url, 'http://mock.local')
      const method = request.method.toLowerCase() as HttpMethod
      const urlPath = stripBasePath(parsedUrl.pathname, basePath)

      const matched: MatchResult = matchRoute(index, method, urlPath)
      if (matched.type === 'not_found') {
        return new Response(
          JSON.stringify({
            error: {
              code: 'NOT_FOUND',
              message: `${method.toUpperCase()} ${urlPath} 는 정의되지 않은 경로입니다`,
              details: [],
            },
          }),
          {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          },
        )
      }

      if (matched.type === 'method_not_allowed') {
        const allow = matched.allowed
          .map((m: string) => m.toUpperCase())
          .join(', ')
        return new Response(null, {
          status: 405,
          headers: { Allow: allow },
        })
      }

      const { entry, pathParams } = matched
      options.onRequest?.({
        method,
        path: entry.openApiPath,
        ...(entry.operationId !== undefined && {
          operationId: entry.operationId,
        }),
      })

      const ov = entry.operationId ? overrides.get(entry.operationId) : undefined
      if (ov) {
        const ovHeaders = ov.headers ?? {}
        if (ov.body === undefined || NULL_BODY_STATUSES.has(ov.status) || method === 'head') {
          return new Response(null, { status: ov.status, headers: ovHeaders })
        }
        const ct =
          ovHeaders['Content-Type'] ??
          ovHeaders['content-type'] ??
          'application/json'
        return new Response(serializeResponseBody(ct, ov.body), {
          status: ov.status,
          headers: { ...ovHeaders, 'Content-Type': ct },
        })
      }

      const queryParams: Record<string, string | string[]> = {}
      for (const [k, v] of parsedUrl.searchParams.entries()) {
        appendRecordParam(queryParams, k, v)
      }

      const headers: Record<string, string> = {}
      request.headers.forEach((v, k) => {
        headers[k] = v
      })

      const contentType = request.headers.get('content-type') ?? undefined
      const parsedBody =
        method !== 'get' && method !== 'head' && request.body !== null
          ? await parseFetchBody(request, contentType)
          : { body: undefined }
      const rawQueryString = extractRawQueryString(request.url)

      const route =
        compiledRoutes.get(entry) ?? new RouteResponses(entry.responses)

      const hr = handleRouteRequest(
        {
          pathParams,
          queryParams,
          ...(rawQueryString !== undefined ? { rawQueryString } : {}),
          headers,
          body: parsedBody.body,
          ...(parsedBody.parseError ? { bodyParseError: parsedBody.parseError } : {}),
          contentType,
          url: request.url,
        },
        entry,
        parsed.securitySchemes,
        configuredPlugins,
        route,
      )

      if (
        hr.type === 'validation-error' ||
        hr.type === 'schema-error' ||
        hr.type === 'no-response'
      ) {
        return new Response(JSON.stringify(hr.body), {
          status: hr.status,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      const picked = hr.picked
      await notifyCallbackAttempts(hr.callbacks, options.onCallback)
      if (request.signal?.aborted) {
        throw toAbortError(request.signal)
      }

      if (NULL_BODY_STATUSES.has(picked.status) || method === 'head') {
        return new Response(null, {
          status: picked.status,
          headers: toResponseHeaders(picked.headers),
        })
      }

      if (isStreamingContentType(picked.contentType)) {
        let cancelled = false
        const readable = new ReadableStream({
          async start(controller) {
            const enc = new TextEncoder()
            try {
              for await (const chunk of route.streamChunks(picked)) {
                if (cancelled || request.signal?.aborted) break
                controller.enqueue(enc.encode(chunk))
              }
              if (!cancelled) {
                controller.close()
              }
            } catch (err) {
              if (!cancelled) {
                controller.error(err)
              }
            }
          },
          cancel() {
            cancelled = true
          },
        })
        return new Response(readable, {
          status: picked.status,
          headers: toResponseHeaders(picked.headers, {
            'Content-Type': picked.contentType,
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          }),
        })
      }

      return new Response(route.serializedBody(picked), {
        status: picked.status,
        headers: toResponseHeaders(picked.headers, {
          'Content-Type': picked.contentType,
        }),
      })
    },
    override(operationId, response) {
      overrides.set(operationId, response)
    },
    clearOverride(operationId) {
      overrides.delete(operationId)
    },
    clearOverrides() {
      overrides.clear()
    },
    reset() {
      overrides.clear()
      for (const p of configuredPlugins) {
        p.reset?.()
      }
    },
  }
}
