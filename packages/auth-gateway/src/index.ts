/**
 * `@oa-sdk/auth-gateway` — Full Standalone Multi-Surface AOP Auth & Composable Gateway Package.
 *
 * Pure Web-Standard Subpaths (Zero `node:*`, Zero `Buffer`):
 *   - `./aop`         — Domain-neutral AOP kernel (`JoinPoint`, `Pointcut`, `Advice`, `Aspect`, `Weaver`)
 *   - `./coord-index` — `qa-sdk` coordinate compression (`WeightedIndex`, `DisjointUnionIndex`, `PartialBinder`, `ScopedDisjointPermissionIndex`, WebCrypto `VersionedBitmap`, `createCoordBitmapAspect`)
 *   - `./matrix`      — Signed Permission Matrix (`compileMatrixDenyIndex`, `previewMatrixDiff`, `PermissionMatrixAuthority`, `createMatrixPermissionAspect`)
 *   - `./fsm`         — 2-Pass Lifecycle FSM (`UNREGISTERED -> REGISTERED -> DELEGATED`, ReBAC hook, `#20` Observation Plane & Cramér's V)
 *   - `./edge-guard`  — Edge Security Guard (double-slash normalization, scanner/DCR block, MCP Origin defense, RFC 9728 PRM)
 *   - `./auth`        — Universal Auth Engine (`oa1.*` HMAC-SHA256 RFC 4648 §3.5, monotonic attenuation, Security Aspects, MCP 2026-07-28 guard)
 *   - `./gateway`     — AOP-woven Composable Multi-Surface Gateway (`createAuthGateway`, loopback SSRF proxy)
 *   - `./edge`        — Unified Pure Web-Standard bundle
 *
 * Node Runtime Subpath:
 *   - `./node`        — `createAuthGatewayNodeServer`, `loadAuthPolicyFile`, `createAuthEngineFromCliFlags`, `authorizeCliInvocation`
 */
export * from './edge.js'
export * from './node.js'
