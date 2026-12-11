/**
 * [COMPAT:AUTH-GATEWAY]
 * @deprecated Import directly from `@oa-sdk/auth-gateway/aop`.
 *
 * Quarantined backward-compatibility shim for `@oa-sdk/authoring-kit/aop`.
 * Explicit named re-exports satisfy `scripts/lib/api-index.ts` (no dependency wildcard exports).
 * See `src/compat/auth-gateway/README.md` for the 5-step removal checklist.
 */
export {
  AOP_ORDER,
  AopRateLimitError,
  AopTimeoutError,
  DEFAULT_SECURITY_RESPONSE_HEADERS,
  SlidingWindowRateLimiter,
  composeAspects,
  createAspectWeaver,
  createSecurityHeadersAspect,
  createSlidingWindowRateLimitAspect,
  createTelemetryAuditAspect,
  createTimeoutAspect,
  matchesPointcut,
  weaveFetchHandler,
  weaveFunction,
  weaveObject,
  type AopAdviceOutcome,
  type AopAspect,
  type AopAspectDescriptor,
  type AopJoinPoint,
  type AopJoinPointInit,
  type AopPointcut,
  type AopSurfaceKind,
  type AopTelemetryAuditEvent,
  type AopTelemetrySink,
  type AopWeaver,
  type AsyncWovenObject,
  type CreateAspectWeaverOptions,
  type CreateRateLimitAspectOptions,
  type CreateSecurityHeadersAspectOptions,
  type CreateTelemetryAuditAspectOptions,
  type CreateTimeoutAspectOptions,
  type FetchJoinPointMeta,
  type WeaveFetchHandlerOptions,
  type WeaveFunctionOptions,
  type WeaveObjectOptions,
} from '@oa-sdk/auth-gateway/aop'
