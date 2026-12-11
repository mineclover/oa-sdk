/**
 * Backward-compatible re-export shim from canonical standalone `@oa-sdk/auth-gateway/gateway`.
 */
export {
  GATEWAY_ROUTE_ID_HEADER,
  GATEWAY_SECURITY_HEADERS,
  PRINCIPAL_ID_HEADER,
  PRINCIPAL_ROLES_HEADER,
  PRINCIPAL_SCHEME_HEADER,
  PRINCIPAL_SCOPES_HEADER,
  PRINCIPAL_TENANT_HEADER,
  createAuthGateway,
  createGatewayHeaderSanitizationAspect,
  createGatewayHttpProxyHandler,
  createSurfaceRouteBinding,
  type AuthGatewayInstance,
  type CreateAuthGatewayOptions,
  type CreateHttpProxyHandlerOptions,
  type GatewayAspect,
  type GatewayAspectJoinPointMeta,
  type GatewayDispatchContext,
  type GatewayRouteBinding,
  type GatewayRouteHandler,
} from '@oa-sdk/auth-gateway/gateway'
