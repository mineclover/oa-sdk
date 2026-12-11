/**
 * `@oa-sdk/authoring-kit/auth` entrypoint:
 *   - Canonical workspace-specific adapters (Authoring-Kit owned):
 *     - Node Filesystem ACL Facade + HTTP Handler (`./filesystem.js`)
 *     - Node CLI Transport Auth Guard + HTTP Handler (`./cli.js`)
 *   - Deprecated backward-compatibility re-export of `@oa-sdk/auth-gateway` (isolated under
 *     `../compat/auth-gateway/` — see its README.md for 1-step removal).
 */
export * from './filesystem.js'
export * from './cli.js'
// [COMPAT:AUTH-GATEWAY] Delete this line when dropping legacy `@oa-sdk/authoring-kit/auth` re-exports
export * from '../compat/auth-gateway/full.js'
