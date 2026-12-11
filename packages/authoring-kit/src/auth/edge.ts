/**
 * Pure Web Standard Universal Auth & Composable Gateway entrypoint
 * (ZERO `node:*` imports, ZERO `Buffer` — safe for Cloudflare Workers, Durable Objects,
 * Browser WASM, Deno, and Node 24/26).
 */
export * from './core.js'
export * from './mcp.js'
export * from './gateway.js'
