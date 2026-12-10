import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OasDocument } from '@oa-sdk/parser'
import {
  ClientError,
  createFetchTransport,
  createInProcessFetchTransport,
  generateClient,
  resolveClientTransport,
} from '../../index.js'

const MINI_SPEC: OasDocument = {
  openapi: '3.1.0',
  info: { title: 'TransportTestApi', version: '1.0.0' },
  paths: {
    '/items': {
      get: {
        operationId: 'listItems',
        parameters: [
          { name: 'tag', in: 'query', required: false, schema: { type: 'string' } },
        ],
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
              },
            },
          },
        },
      },
      post: {
        operationId: 'createItem',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name'],
                properties: { name: { type: 'string' } },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'created',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id'],
                  properties: { id: { type: 'string' } },
                },
              },
            },
          },
          '422': {
            description: 'validation error',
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

describe('Protocol-swappable ClientTransport layer', () => {
  it('resolves transport precedence cleanly without hitting global fetch', async () => {
    const customFetch = vi.fn(async () => new Response(JSON.stringify({ via: 'fetch' }), { status: 200 }))
    const customTransport = createFetchTransport(customFetch, 'custom')

    expect(resolveClientTransport({ transport: customTransport, fetch: customFetch }).name).toBe('custom')
    expect(resolveClientTransport({ fetch: customFetch }).name).toBe('custom-fetch')
    expect(resolveClientTransport({}).name).toBe('global-fetch')

    const res = await customTransport.send({ url: 'http://in-process/test', init: { method: 'GET' } })
    expect(await res.json()).toEqual({ via: 'fetch' })
    expect(customFetch).toHaveBeenCalledTimes(1)
  })

  it('generates clients that work across createInProcessFetchTransport and custom fetch with zero sockets', async () => {
    const code = generateClient(MINI_SPEC, { banner: false })
    expect(code).toContain('transport?: ClientTransport | undefined')
    expect(code).toContain('fetch?: ClientFetchLike | undefined')
    expect(code).toContain('__send(url.toString(), fetchInit, operationId)')

    const tmp = mkdtempSync(join(tmpdir(), 'oa-client-transport-'))
    try {
      const clientFile = join(tmp, 'client.ts')
      // Replace ClientError import only if generated standalone omits runtime ClientError class check:
      writeFileSync(clientFile, code, 'utf8')
        const mod = (await import(clientFile)) as {
        createClient: (cfg: Record<string, unknown>) => {
          listItems: (query?: { tag?: string }) => Promise<{ items: string[] }>
          createItem: (body: { name: string }) => Promise<{ id: string }>
        }
      }

      const globalFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        throw new Error('globalThis.fetch must not be called when transport or custom fetch is provided')
      })

      try {
        // 1) In-Process Request -> Response handler
        const seenOps: Array<string | undefined> = []
        const seenRequests: Request[] = []
        const baseTransport = createInProcessFetchTransport(async (req) => {
          seenRequests.push(req)
          const u = new URL(req.url)
          if (req.method === 'GET' && u.pathname === '/items') {
            return new Response(
              JSON.stringify({ items: [u.searchParams.get('tag') ?? 'all'] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          }
          if (req.method === 'POST' && u.pathname === '/items') {
            const payload = (await req.json()) as { name?: string }
            if (!payload.name) {
              return new Response(JSON.stringify({ error: 'name required' }), {
                status: 422,
                headers: { 'Content-Type': 'application/json' },
              })
            }
            return new Response(JSON.stringify({ id: 'item-1' }), {
              status: 201,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          return new Response('Not found', { status: 404 })
        })

        const wrappedTransport = {
          name: 'spy-in-process',
          send: (req: { url: string; init: RequestInit; operationId?: string }) => {
            seenOps.push(req.operationId)
            return baseTransport.send(req)
          },
        }

        const inProcessClient = mod.createClient({
          baseUrl: 'http://in-process.local',
          transport: wrappedTransport,
          middleware: [
            {
              onRequest: (_u: string, init: RequestInit) => {
                const headers = new Headers(init.headers)
                headers.set('x-protocol', 'in-process')
                return { ...init, headers }
              },
            },
          ],
        })

        const listed = await inProcessClient.listItems({ tag: 'alpha' })
        expect(listed).toEqual({ items: ['alpha'] })
        expect(seenRequests[0]?.headers.get('x-protocol')).toBe('in-process')
        expect(seenOps).toContain('listItems')

        await expect(inProcessClient.createItem({ name: '' })).rejects.toMatchObject({
          status: 422,
          body: { error: 'name required' },
        })
        expect(ClientError).toBeDefined()

        // 2) Custom fetch function injection
        const customFetchClient = mod.createClient({
          baseUrl: 'http://custom-fetch.local',
          fetch: async (_input: string | URL | Request, init?: RequestInit) =>
            new Response(
              JSON.stringify({ id: init?.method === 'POST' ? 'via-fetch' : 'bad' }),
              { status: 201, headers: { 'Content-Type': 'application/json' } },
            ),
        })
        expect(await customFetchClient.createItem({ name: 'hello' })).toEqual({
          id: 'via-fetch',
        })
        expect(globalFetchSpy).not.toHaveBeenCalled()
      } finally {
        globalFetchSpy.mockRestore()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('honors pre-aborted and mid-flight AbortSignal in createInProcessFetchTransport', async () => {
    const preAc = new AbortController()
    preAc.abort(new Error('pre-aborted'))
    const handler = vi.fn(async () => new Response('ok', { status: 200 }))
    const transport = createInProcessFetchTransport(handler)

    await expect(
      transport.send({
        url: 'http://in-process.local/abort',
        init: { method: 'GET', signal: preAc.signal },
      }),
    ).rejects.toThrow('pre-aborted')
    expect(handler).not.toHaveBeenCalled()

    const midAc = new AbortController()
    const slowTransport = createInProcessFetchTransport(
      () => new Promise<Response>(() => {}),
    )
    const pending = slowTransport.send({
      url: 'http://in-process.local/slow',
      init: { method: 'GET', signal: midAc.signal },
    })
    midAc.abort(new Error('cancelled-mid-flight'))
    await expect(pending).rejects.toThrow('cancelled-mid-flight')
  })
})
