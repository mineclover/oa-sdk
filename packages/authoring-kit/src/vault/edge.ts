/**
 * Pure Web Standard Spec Vault entrypoint (zero `node:*` imports, zero `Buffer`):
 * safe for Browser WASM (`sql.js`), Cloudflare Workers + Durable Objects / R2, and Edge runtimes.
 */
// [COMPAT:AUTH-GATEWAY] Delete this line when dropping auth/gateway re-exports from `./vault-edge`
export * from '../compat/auth-gateway/edge.js'
export * from '../scanner-core.js'
export * from './canonical.js'
export * from './diff.js'
export * from './graph-projection.js'
export * from './portable-store.js'
export * from './remote.js'
export * from './storage-ports.js'
export * from './types.js'
