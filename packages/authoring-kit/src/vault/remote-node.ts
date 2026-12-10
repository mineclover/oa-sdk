import { createServer, type Server } from 'node:http'
import { createSpecVaultHttpHandler } from './remote.js'
import type { SpecVaultStore } from './types.js'

export interface SpecVaultNodeServerHandle {
  readonly server: Server
  readonly host: string
  readonly port: number
  readonly url: string
  close(): Promise<void>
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
  },
): Promise<SpecVaultNodeServerHandle> {
  const host = options?.host ?? '127.0.0.1'
  const port = options?.port ?? 0
  const handler = createSpecVaultHttpHandler(store, { authToken: options?.authToken })

  const server = createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host ?? `${host}:${port}`}`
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
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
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
      res.statusCode = 500
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          error: 'NODE_BRIDGE_ERROR',
          detail: error instanceof Error ? error.message : String(error),
        }),
      )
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
  const url = `http://${host}:${actualPort}`

  return {
    server,
    host,
    port: actualPort,
    url,
    close: async () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}
