/**
 * Node `http.Server` host for `AuthGatewayInstance` (`createAuthGateway`),
 * with bounded request body size (`HTTP 413`), SSE streaming pass-through,
 * IPv6 host literal formatting, and graceful shutdown.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { GATEWAY_SECURITY_HEADERS, type AuthGatewayInstance } from './gateway.js'

const DEFAULT_MAX_GATEWAY_BODY_BYTES = 16 * 1024 * 1024

class GatewayPayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body exceeds ${limitBytes} bytes limit`)
    this.name = 'GatewayPayloadTooLargeError'
  }
}

function formatHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

async function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return undefined
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      throw new GatewayPayloadTooLargeError(maxBytes)
    }
    chunks.push(buf)
  }
  if (chunks.length === 0) return undefined
  const combined = Buffer.concat(chunks)
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength)
}

export interface AuthGatewayNodeServerHandle {
  readonly server: Server
  readonly host: string
  readonly port: number
  readonly url: string
  readonly gateway: AuthGatewayInstance
  close(): Promise<void>
}

export async function createAuthGatewayNodeServer(
  gateway: AuthGatewayInstance,
  options?: {
    readonly host?: string | undefined
    readonly port?: number | undefined
    readonly maxBodyBytes?: number | undefined
  },
): Promise<AuthGatewayNodeServerHandle> {
  const host = options?.host ?? '127.0.0.1'
  const port = options?.port ?? 0
  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_GATEWAY_BODY_BYTES

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const ac = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) ac.abort()
    }
    res.on('close', onClose)
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined

    try {
      const origin = `http://${req.headers.host ?? `${formatHost(host)}:${port}`}`
      const fullUrl = new URL(req.url ?? '/', origin).toString()
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v)
        else if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item)
        }
      }
      const bodyBytes = await readBoundedBody(req, maxBodyBytes)
      let bodyInit: ArrayBuffer | undefined
      if (bodyBytes !== undefined) {
        const copy = new Uint8Array(bodyBytes.byteLength)
        copy.set(bodyBytes)
        bodyInit = copy.buffer
      }

      const webReq = new Request(fullUrl, {
        method: req.method ?? 'GET',
        headers,
        signal: ac.signal,
        ...(bodyInit !== undefined ? { body: bodyInit } : {}),
      })
      const webRes = await gateway.fetch(webReq)
      if (ac.signal.aborted || res.writableEnded) return

      res.statusCode = webRes.status
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value)
      })
      if (!webRes.body) {
        res.end()
        return
      }
      reader = webRes.body.getReader()
      while (true) {
        if (ac.signal.aborted || res.writableEnded) break
        const { done, value } = await reader.read()
        if (done) break
        if (value && !res.writableEnded) {
          res.write(Buffer.from(value))
        }
      }
      if (!res.writableEnded) {
        res.end()
      }
    } catch (err) {
      if (!res.headersSent) {
        const statusCode = err instanceof GatewayPayloadTooLargeError ? 413 : 500
        res.statusCode = statusCode
        res.setHeader('content-type', 'application/json; charset=utf-8')
        for (const [k, v] of Object.entries(GATEWAY_SECURITY_HEADERS)) {
          res.setHeader(k, v)
        }
        res.end(
          JSON.stringify({
            error: statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : 'GATEWAY_ERROR',
            detail: err instanceof Error ? err.message : String(err),
          }),
        )
      } else if (!res.writableEnded) {
        res.end()
      }
    } finally {
      res.removeListener('close', onClose)
      await reader?.cancel().catch(() => {})
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => {
      server.removeListener('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const url = `http://${formatHost(host)}:${actualPort}`

  let closePromise: Promise<void> | undefined
  return {
    server,
    host,
    port: actualPort,
    url,
    gateway,
    close: async () => {
      if (closePromise) return closePromise
      closePromise = new Promise<void>((resolveClose) => {
        server.closeIdleConnections?.()
        server.close(() => resolveClose())
        server.closeAllConnections?.()
      })
      return closePromise
    },
  }
}
