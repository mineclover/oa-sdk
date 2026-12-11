/**
 * [COMPAT:AUTH-GATEWAY]
 * @deprecated Import directly from `@oa-sdk/auth-gateway` (or `@oa-sdk/auth-gateway/node`).
 *
 * Quarantined full (Edge + Node) backward-compatibility shim for
 * `@oa-sdk/authoring-kit` root and `@oa-sdk/authoring-kit/auth`.
 * See `src/compat/auth-gateway/README.md` for the 5-step removal checklist.
 */
export * from './edge.js'

export {
  authorizeCliInvocation,
  createAuthEngineFromCliFlags,
  createAuthGatewayNodeServer,
  loadAuthPolicyFile,
  type AuthGatewayNodeServerHandle,
  type AuthorizeCliInvocationInput,
  type CreateAuthEngineFromCliFlagsOptions,
} from '@oa-sdk/auth-gateway/node'
