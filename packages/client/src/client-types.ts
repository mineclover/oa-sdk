/**
 * Client runtime types, options, middleware, and standard authentication helpers.
 *
 * @oa-sdk/client
 */

import type { BinaryCodecAdapter } from './codec/index.js'

export type ClientMethodOptions = {
  signal?: AbortSignal | null | undefined
  headers?: Record<string, string> | undefined
}

export type ClientMiddleware = {
  onRequest?: ((url: string, init: RequestInit) => RequestInit | Promise<RequestInit>) | undefined
  onResponse?: ((response: Response) => Response | Promise<Response>) | undefined
  onError?: ((error: Error) => void) | undefined
}

export type ClientResponse<TBody = unknown, THeaders extends object = Record<string, never>> = {
  body: TBody
  headers: THeaders
  response: Response
}

export type ClientFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export type ClientTransportRequest = {
  url: string
  init: RequestInit
  operationId?: string | undefined
}

export type ClientTransport = {
  readonly name?: string | undefined
  send(request: ClientTransportRequest): Promise<Response>
}

export type ClientConfig = {
  baseUrl?: string | undefined
  headers?: Record<string, string> | undefined
  middleware?: ClientMiddleware[] | undefined
  timeout?: number | undefined
  retry?: {
    maxRetries?: number | undefined
    baseDelay?: number | undefined
  } | undefined
  validate?: boolean | undefined
  codecs?: Record<string, BinaryCodecAdapter> | readonly BinaryCodecAdapter[] | undefined
  transport?: ClientTransport | undefined
  fetch?: ClientFetchLike | undefined
}

/**
 * Wrap any Web-standard `fetch` function into a reusable {@link ClientTransport}.
 */
export function createFetchTransport(
  fetchImpl?: ClientFetchLike,
  name = 'fetch',
): ClientTransport {
  const impl: ClientFetchLike =
    fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  return {
    name,
    send: ({ url, init }) => impl(url, init),
  }
}

function toAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError')
  }
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

/**
 * Adapt an in-process `(request: Request) => Promise<Response>` handler (such as
 * `PortableGraphNode.fetch` or `@oa-sdk/mock-server`'s `createFetchMockHandler`) into
 * a zero-socket {@link ClientTransport}.
 */
export function createInProcessFetchTransport(
  handler: (request: Request) => Promise<Response>,
  options?: { name?: string },
): ClientTransport {
  return {
    name: options?.name ?? 'in-process-fetch',
    send: ({ url, init }) => {
      const signal = init.signal
      if (signal?.aborted) {
        return Promise.reject(toAbortError(signal))
      }
      const reqInit: RequestInit & { duplex?: 'half' } =
        typeof ReadableStream !== 'undefined' && init.body instanceof ReadableStream
          ? { ...init, duplex: 'half' }
          : init
      const request = new Request(url, reqInit)
      if (!signal) {
        return handler(request)
      }
      return new Promise<Response>((resolve, reject) => {
        const onAbort = () => reject(toAbortError(signal))
        signal.addEventListener('abort', onAbort, { once: true })
        Promise.resolve()
          .then(() => handler(request))
          .then(
            (response) => {
              signal.removeEventListener('abort', onAbort)
              resolve(response)
            },
            (err) => {
              signal.removeEventListener('abort', onAbort)
              reject(err)
            },
          )
      })
    },
  }
}

/**
 * Resolve the effective {@link ClientTransport} from `ClientConfig` (`transport` takes precedence over `fetch`).
 */
export function resolveClientTransport(
  config: Pick<ClientConfig, 'transport' | 'fetch'> = {},
): ClientTransport {
  if (config.transport) return config.transport
  return createFetchTransport(config.fetch, config.fetch ? 'custom-fetch' : 'global-fetch')
}

/** Auth middleware — HTTP Bearer token */
export function bearerAuth(token: string): ClientMiddleware {
  return {
    onRequest: (_url, init) => {
      const headers = new Headers(init.headers)
      headers.set('Authorization', `Bearer ${token}`)
      return { ...init, headers }
    },
  }
}

/** Auth middleware — HTTP Basic Auth */
export function basicAuth(username: string, password: string): ClientMiddleware {
  return {
    onRequest: (_url, init) => {
      const headers = new Headers(init.headers)
      const encoded = typeof btoa !== 'undefined'
        ? btoa(`${username}:${password}`)
        : Buffer.from(`${username}:${password}`).toString('base64')
      headers.set('Authorization', `Basic ${encoded}`)
      return { ...init, headers }
    },
  }
}

/** Auth middleware — API Key (header or cookie) */
export function apiKeyAuth(
  nameOrKey: string,
  keyOrLocation?: string,
  location: 'header' | 'cookie' = 'header'
): ClientMiddleware {
  let name: string
  let key: string
  let loc: 'header' | 'cookie' = location

  if (!keyOrLocation) {
    name = 'X-API-Key'
    key = nameOrKey
  } else if (keyOrLocation === 'header' || keyOrLocation === 'cookie') {
    name = 'X-API-Key'
    key = nameOrKey
    loc = keyOrLocation
  } else {
    name = nameOrKey
    key = keyOrLocation
  }

  return {
    onRequest: (_url, init) => {
      const headers = new Headers(init.headers)
      if (loc === 'cookie') {
        const existing = headers.get('Cookie') ?? ''
        headers.set('Cookie', existing ? `${existing}; ${name}=${key}` : `${name}=${key}`)
      } else {
        headers.set(name, key)
      }
      return { ...init, headers }
    },
  }
}
