/**
 * Pure Web Standard Universal Auth, AOP Security Aspects & Composable Gateway entrypoint
 * (ZERO `node:*` imports, ZERO `Buffer` — safe for Cloudflare Workers, Durable Objects,
 * Browser WASM, Deno, and Node 24/26).
 */
export * from '../aop/index.js'
export * from './core.js'
export * from './aspects.js'
export * from './mcp.js'
export * from './gateway.js'
