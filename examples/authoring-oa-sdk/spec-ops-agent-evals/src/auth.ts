/**
 * Thin re-export facade pointing directly to canonical `@oa-sdk/auth-gateway`
 * plus Authoring-Kit's workspace-specific FS & CLI transport adapters.
 * Zero dependency on `@oa-sdk/authoring-kit/src/compat/auth-gateway`.
 */
export * from '../../../../packages/auth-gateway/src/index.js'
export * from '../../../../packages/authoring-kit/src/auth/filesystem.js'
export * from '../../../../packages/authoring-kit/src/auth/cli.js'
