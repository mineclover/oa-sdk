import { createServer, type Server } from 'node:http'
import type { AuthEngine } from '@oa-sdk/auth-gateway/auth'
import { createSpecVaultHttpHandler } from './remote.js'
import type { SpecVaultStore } from './types.js'

export interface SpecVaultNodeServerHandle {
  readonly server: Server
  readonly host: string
  readonly port: number
  readonly url: string
  close(): Promise<void>
}

const DEFAULT_MAX_BODY_BYTES = 128 * 1024 * 1024

function formatUrlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/**
 * Starts a local/self-hosted Node `http.Server` serving a `SpecVaultStore`
 * via `createSpecVaultHttpHandler` (used by `oa-authoring vault serve` and tests).
 */
export async function createSpecVaultNodeServer(
  store: SpecVaultStore,
  options?: {
    readonly host?: string | undefined
    readonly port?: number | undefined
    readonly authToken?: string | undefined
    readonly auth?: AuthEngine | undefined
    readonly vaultKey?: string | undefined
    readonly maxBodyBytes?: number | undefined
  },
): Promise<SpecVaultNodeServerHandle> {
  const host = options?.host ?? '127.0.0.1'
  const port = options?.port ?? 0
  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const handler = createSpecVaultHttpHandler(store, {
    ...(options?.auth !== undefined ? { auth: options.auth } : {}),
    ...(options?.authToken !== undefined ? { authToken: options.authToken } : {}),
    ...(options?.vaultKey !== undefined ? { vaultKey: options.vaultKey } : {}),
  })

  const server = createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host ?? `${formatUrlHost(host)}:${port}`}`
      const fullUrl = new URL(req.url ?? '/', origin).toString()
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') {
          headers.set(k, v)
        } else if (Array.isArray(v)) {
          for (const entry of v) headers.append(k, entry)
        }
      }

      const chunks: Buffer[] = []
      let totalBytes = 0
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          totalBytes += buf.byteLength
          if (totalBytes > maxBodyBytes) {
            res.statusCode = 413
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.end(
              JSON.stringify({
                error: 'PAYLOAD_TOO_LARGE',
                detail: `Request body exceeds ${maxBodyBytes} bytes`,
              }),
            )
            return
          }
          chunks.push(buf)
        }
      }
      const rawBody = chunks.length > 0 ? Buffer.concat(chunks) : undefined
      const bodyInit =
        rawBody !== undefined
          ? rawBody.buffer.slice(rawBody.byteOffset, rawBody.byteOffset + rawBody.byteLength)
          : undefined

      const request = new Request(fullUrl, {
        method: req.method ?? 'GET',
        headers,
        ...(bodyInit !== undefined ? { body: bodyInit } : {}),
      })
      const response = await handler(request)
      res.statusCode = response.status
      response.headers.forEach((value, key) => {
        res.setHeader(key, value)
      })
      const arrayBuf = await response.arrayBuffer()
      res.end(Buffer.from(arrayBuf))
    } catch (error) {
      if (!res.headersSent) {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            error: 'NODE_BRIDGE_ERROR',
            detail: error instanceof Error ? error.message : String(error),
          }),
        )
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const url = `http://${formatUrlHost(host)}:${actualPort}`

  return {
    server,
    host,
    port: actualPort,
    url,
    close: async () =>
      new Promise<void>((resolve, reject) => {
        server.closeIdleConnections?.()
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}
