# AOP 횡단 관심사 · 매트릭스/좌표 비트맵 권한 & 조합형 게이트웨이 가이드

독립 순수 Web Standard 라이브러리 **`@oa-sdk/auth-gateway`** (`./aop`, `./coord-index`, `./matrix`, `./fsm`, `./edge-guard`, `./auth`, `./gateway`, `./edge`, `./node` — `@oa-sdk/authoring-kit/aop` · `/auth` · `/auth-edge`는 100% 하위 호환 re-export)를 기반으로 **파일 시스템 · MCP 2026-07-28 · CLI · ACP v2 · Spec Vault(TS / Rust / Cloudflare Workers) · Studio · 통합 게이트웨이** 전반에 Edge 보안 가드 · 인증 · `qa-sdk` 원리 기반 O(1) 좌표 비트맵/서명 Permission Matrix(Pass 1) · 3-State 리소스 수명주기 FSM & ReBAC(Pass 2) · 레이트 리미트 · 권한 축소 · `#20` 비순환 관측 감사를 **핵심 비즈니스 로직과 완전히 분리해 위빙(Weaving)**하는 정본 가이드입니다.

- **설계 · 수학적 원리 정본**: [AOP 인증 · 좌표 비트맵 · 서명 매트릭스 · 2-Pass FSM & 게이트웨이 설계 원리](../concepts/auth-gateway-principles.md)
- **독립 보안·게이트웨이 라이브러리**: [`@oa-sdk/auth-gateway`](../../packages/auth-gateway/README.md) (`packages/auth-gateway/src/{aop,coord-index,matrix,fsm,edge-guard,core,aspects,mcp,gateway,edge,node}.ts`)
- **TypeSpec SSOT 계약**: [auth-policy.v1.tsp](../../packages/authoring-kit/tsp/auth-policy.v1.tsp) → [auth-policy.v1.schema.json](../../packages/authoring-kit/schemas/auth-policy.v1.schema.json) (`oa-auth-policy/v1`, `AuthPointcutSpec`, `AuthAspectRuleSpec`)
- **워크스페이스 FS/CLI 어댑터 & 격리된 하위 호환 계층**: [`@oa-sdk/authoring-kit`](../../packages/authoring-kit/README.md) ([auth/filesystem.ts](../../packages/authoring-kit/src/auth/filesystem.ts) · [auth/cli.ts](../../packages/authoring-kit/src/auth/cli.ts) · 제거용 격리 심 [`compat/auth-gateway/README.md`](../../packages/authoring-kit/src/compat/auth-gateway/README.md))
- **Rust 와이어 호환 구현**: [auth.rs](../../crates/spec-vault-rs/src/auth.rs) (`oa1.*` HMAC-SHA256 + RFC 4648 §3.5 정규 Base64URL)
- **L2 통합 게이트웨이**: [unified-gateway-server.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/unified-gateway-server.ts)
- **연관 정본**: [시스템 아키텍처](./orchestration-architecture.md) · [서버 기동 & 운영](./orchestration-server-operations.md) · [에이전트 운영](./orchestration-agent-operations.md) · [API Index](../internal/api-index.md#auth-gateway-oa-sdkauth-gateway)

---

## 1. AOP 아키텍처: 핵심 관심사(Targets) × 횡단 관심사(Aspects)

인증·레이트 리미트·헤더 스푸핑 방지·권한 축소(Attenuation)·감사를 각 서피스 코드 안에 뒤섞지(tangling) 않고, **횡단 관심사 애스펙트(Aspect)**로 모듈화해 **포인트컷(Pointcut)**이 일치하는 **결합 지점(JoinPoint)**에 양파(Onion) 구조로 합성합니다.

```mermaid
flowchart TB
  subgraph XC["Cross-Cutting Aspects (AOP Onion · Order Ascending = Outermost First)"]
    A10["Order 10 · ENVELOPE<br/>Security Headers / Route ID"]
    A12["Order 12 · OBSERVE<br/>#20 Non-Circular passLayer + rebacCalled Observation Plane"]
    A15["Order 15 · EDGE_GUARD<br/>Double-Slash Normalization · Scanner/DCR · Origin · RFC 9728 PRM"]
    A20["Order 20 · AUTH<br/>Verify Credential · Scope · Tenant · Surface ACL"]
    A22["Order 22 · PASS1_MATRIX<br/>qa-sdk O(1) Coord Bitmap & Signed Permission Matrix (0 ReBAC RPC)"]
    A25["Order 25 · PASS2_INSTANCE<br/>3-State Lifecycle FSM (UNREGISTERED→REGISTERED→DELEGATED) · ReBAC Hook"]
    A30["Order 30 · RATE_LIMIT<br/>Per-Principal Sliding Window (429 Retry-After)"]
    A40["Order 40 · SANITIZE<br/>Strip Spoofed Headers · Filter Env · Strip _meta"]
    A50["Order 50 · ATTENUATION<br/>Monotonic Narrower oa1.* Child Token"]
    A60["Order 60 · AUDIT / 70 · TIMEOUT / 100 · CUSTOM<br/>Post-Auth BLAKE3 Audit · 504 Timeout · User Aspects"]
    A10 --> A12 --> A15 --> A20 --> A22 --> A25 --> A30 --> A40 --> A50 --> A60
  end

  subgraph TARGETS["Core Domain Targets (7 Runtime Surfaces)"]
    FS["Filesystem<br/>/v1/fs · AuthFS"]
    MCP["MCP 2026-07-28<br/>/mcp · STDIO · Rust"]
    CLI["CLI Subprocess<br/>/v1/cli · oa-authoring"]
    ACP["ACP v2<br/>acp:serve · Bridge"]
    VAULT["Spec Vault<br/>TS · Rust · CF DO/R2"]
    STUDIO["Studio HTTP/SSE<br/>/api/studio"]
    GW["HTTP Proxy / Custom<br/>weaveFunction / Object"]
  end

  A60 --> FS & MCP & CLI & ACP & VAULT & STUDIO & GW
```

### 1.1 AOP 5대 핵심 개념 매핑 (`@oa-sdk/auth-gateway/aop`)

| AOP 개념 | 구현 심볼 | 역할 및 불변식 |
| :--- | :--- | :--- |
| **JoinPoint (결합 지점)** | `AopJoinPoint<TInput, TMeta>` | 서피스 호출 경계의 실행 컨텍스트 (`traceId`, `surface`, `operation`, `resource`, `routeId`, `tenant`, `principalId`, `input`, `meta`, `attributes`, `startedAtMs`). `principalId`를 도메인 중립 필드로 두어 RateLimit·Audit 애스펙트가 Auth 모듈에 의존하지 않습니다. |
| **Pointcut (포인트컷)** | `AopPointcut` · `matchesPointcut()` | 애스펙트가 적용될 대상을 선언적으로 필터링 (`surfaces`, `operations` 글롭/와일드카드, `excludeOperations` 거부 우선, `resources` 글롭, `routeIds`, `tenants`, 사용자 `predicate`). |
| **Advice (어드바이스)** | `before` · `around` · `afterReturning` · `afterThrowing` · `afterFinally` | 양파 모델 실행: `order` 오름차순으로 `before`/`around` 진입, 역순으로 `afterReturning`/`afterThrowing`/`afterFinally` 해제. |
| **Aspect (애스펙트)** | `AopAspect` · `AOP_ORDER` | `id` + `order` + `pointcut` + Advice 조합 단위. **기본 `failOpen: false`(Fail-Closed)** — 보안 애스펙트 오류 시 타깃 실행 즉시 차단. 비핵심 텔레메트리·관측만 명시적 `failOpen: true` 허용. |
| **Weaver (위버)** | `createAspectWeaver` · `composeAspects` · `weaveFunction` · `weaveObject` · `weaveFetchHandler` · `weaveMcpToolHandler` | 애스펙트를 안정 정렬(`order` 오름차순, 동률 시 등록순)해 함수·객체 메서드·Fetch 핸들러·MCP 도구·파일시스템·CLI·게이트웨이에 동일 규약으로 합성합니다. |

### 1.2 표준 실행 우선순위 밴드 (`AOP_ORDER`) & 내장 애스펙트 카탈로그

| 밴드 (`order`) | 서브패스 (`@oa-sdk/auth-gateway/*`) | 내장 애스펙트 팩토리 | 책임 |
| :--- | :--- | :--- | :--- |
| **`10` (`ENVELOPE`)** | `./aop` | `createSecurityHeadersAspect` | `nosniff`·`DENY`·`no-referrer`·`no-store`·`x-oa-gateway-route`·`x-trace-id` 방어 헤더 부여 |
| **`12` (`OBSERVE`)** | `./fsm` | `createAuthzObservationAspect` | **외곽 `#20` 비순환 관측 평면** (`failOpen: true`): Edge·Auth·Pass1·Pass2의 모든 조기 차단과 허용의 `passLayer`·`rebacCalled`를 독립 기록해 Structural-Zero 누수 탐지 및 Cramér's V 직교성 분석 |
| **`15` (`EDGE_GUARD`)** | `./edge-guard` | `createEdgeGuardAspect` | 이중 슬래시 경로 정규화, 스캐너(`.env`/`.git`/`.php`)·공개 DCR(`403`) 차단, HTTP 메서드·URL 화이트리스트, MCP `Origin` DNS-Rebinding 방어, RFC 9728 PRM(`200`) 직서빙, 프리플라이트 Bearer `401` 챌린지 |
| **`20` (`AUTH`)** | `./auth` | `createAuthAspect`, `createMcpAuthAspect` | 정적 Bearer/API-Key·`oa1.*` HMAC-SHA256·사용자 `AuthVerifier` 검증, 서피스·스코프·테넌트·ACL 검사, `jp.principalId` / `AUTH_ATTR_PRINCIPAL` 주입 |
| **`22` (`PASS1_MATRIX`)** | `./coord-index`, `./matrix` | `createCoordBitmapAspect`, `createMatrixPermissionAspect` | **Pass-1 O(1) 0-RPC 권한 판정**: `qa-sdk` 좌표 압축(`WeightedIndex`·`DisjointUnionIndex`·`ScopedDisjointPermissionIndex`·WebCrypto `VersionedBitmap`) 및 서명된 Permission Matrix(`PermissionMatrixAuthority`, O(1) Deny/Allow 인덱스, 변조 시 `503`) |
| **`25` (`PASS2_INSTANCE`)** | `./fsm` | `createPass2LifecycleAspect` | **Pass-2 단방향 3-State FSM**(`UNREGISTERED → REGISTERED → DELEGATED`, 역전이 `409` 차단): `UNREGISTERED`/`REGISTERED`는 0-RPC 로컬 판정, `DELEGATED`만 외부 ReBAC/OpenFGA 훅 호출 (`INV-01` 관리자 바이패스 금지, `INV-02` 장애 시 `503` Fail-Closed) |
| **`30` (`RATE_LIMIT`)** | `./aop` | `createSlidingWindowRateLimitAspect` | `jp.principalId` / 키 기반 슬라이딩 윈도우 할당량 강제(`AopRateLimitError` / `429 Retry-After`) |
| **`40` (`SANITIZE`)** | `./gateway` | `createGatewayHeaderSanitizationAspect` (및 CLI `cli:env-sanitize`) | 클라이언트 스푸핑 `x-oa-principal-*`·원문 인증 헤더 제거, 검증된 신원 헤더 주입, CLI `allowEnvKeys` 필터링 |
| **`50` (`ATTENUATION`)** | `./auth` | `createAttenuationAspect` | 하위 MCP/CLI/프록시 홉에 전달할 **단조 축소(Monotonic)** `oa1.*` 자식 능력 토큰 자동 발급(권한 상승 시 `ESCALATION_DENIED` 차단) |
| **`60` (`AUDIT`)** | `./aop`, `./auth` | `createTelemetryAuditAspect`, `createAuthAuditAspect` | 인가 통과 후 비즈니스 실행 감사: 원문 시크릿 비노출(BLAKE3 프리픽스 `b3:<16-hex>` 지문만 기록), `traceId`·`durationMs`·`outcome` 기록 |
| **`70` (`TIMEOUT`)** | `./aop` | `createTimeoutAspect` | 실행 시간 초과 시 `AopTimeoutError` (`HTTP 504`) fail-closed 차단 |
| **`100` (`DEFAULT`)** | 사용자 정의 | 임의 `AopAspect` | OTel/Langfuse 추적, 커스텀 테넌트 정책, shadow audit, 라우트별 응답 변환 등 (원하는 위치에 `order` 지정) |

### 1.3 핵심 보안 불변식

1. **순수 Web Standard 8대 엣지 서브패스 이식성**: `@oa-sdk/auth-gateway`의 `./aop`, `./coord-index`, `./matrix`, `./fsm`, `./edge-guard`, `./auth`, `./gateway`, `./edge` (및 `@oa-sdk/authoring-kit`의 `./aop`, `./auth-edge`, `./vault-edge`)는 `node:*`와 `Buffer`가 0건이며 Node 24/26, Cloudflare Workers, Durable Objects, Deno, Bun, Browser WASM에서 동일하게 동작합니다.
2. **TS ↔ Rust ↔ Edge 와이어 호환 `oa1.*` 토큰 + RFC 4648 §3.5 비가변성**: `oa1.<b64url(claims)>.<b64url(hmac-sha256)>` 포맷을 TypeScript(`core.ts`), Rust(`crates/spec-vault-rs/src/auth.rs`), Cloudflare Workers(`VAULT_SIGNING_SECRET`)가 동일 검증하며, 양 언어 모두 Base64URL 미사용 패딩 비트가 0이 아니면 거부해 서명 변형(malleability)을 원천 차단합니다.
3. **키 회전 · 폐기 · 단조 축소 · Structural-Zero Fail-Closed**: `kid` 키링 회전, `exp`/`nbf`(클록 스큐 30초), `iss`/`aud`, `jti` 즉시 폐기(`revokeTokenId`), 단조 축소(`attenuateToken`), `VersionedBitmap`/`SignedPermissionMatrix` 이중 키 회전·`cacheEpoch` 강제, 미선언 좌표 조합의 Structural-Zero 차단, 그리고 `UNREGISTERED`/`REGISTERED` 상태에서의 ReBAC 0-RPC 불변식을 일관되게 보장합니다.

---

## 2. 7대 서피스별 인증 · 스코프 · ACL 매트릭스

| 서피스 (`surface`) | 대표 스코프 | 세부 ACL 규칙 (`AuthPrincipal`) | AOP 위빙 진입점 |
| :--- | :--- | :--- | :--- |
| **`filesystem`** | `fs:read`, `fs:write`, `fs:delete`, `fs:list`, `fs:scan` | `allowPaths`, `denyPaths`(거부 우선), `operations`, `workspacePolicy`, `maxReadBytes`, `maxWriteBytes` + 심링크 탈출/Zero-Root-Pollution 차단 | `createAuthenticatedFilesystem({ aspects })`, `createAuthenticatedFilesystemHttpHandler`, `oa-authoring scan --auth-*` |
| **`mcp`** | `mcp:connect`, `mcp:tools:list`, `mcp:tools:call:<tool>`, `mcp:resources:list`, `mcp:resources:read` | `allowServers`, `allowTools`, `denyTools`(거부 우선), `allowResources`, `operations` + `tools/list` 자동 필터링 + `_meta.authorization` 제거 | `createMcpAuthAspect`, `weaveMcpToolHandler`, `MastraAgentCatalogMcpServer`(HTTP/STDIO), `executeStdioMcpTool`, `executeStreamableHttpMcpTool`, Rust `spec-vault mcp` |
| **`cli`** | `cli:exec:<binary>` | `allowBinaries`, `denyBinaries`, `allowSubcommands`, `denyArgPatterns`, `allowCwds`(canonical realpath), `allowEnvKeys` + 자식 감쇠 토큰 주입 | `executeAuthenticatedCliJsonTransport({ aspects })`, `createAuthenticatedCliHttpHandler({ aspects })`, `oa-authoring auth` |
| **`acp`** | `acp:initialize`, `acp:session:create`, `acp:session:resume`, `acp:session:prompt`, `acp:session:cancel`, `acp:session:close`, `acp:agent:<id>`, `acp:admin` | `allowAgents`, `operations`, `maxWorkspacePolicy` + 세션 소유자 격리(`SESSION_OWNER_MISMATCH`) | `createAcpV2Adapter`, `acp:serve`, `AcpV2DelegationBridge` |
| **`vault`** | `vault:health`, `vault:read`, `vault:write`, `vault:cas-ref` | `allowVaultKeys`(`X-Vault-Key` 테넌트 격리), `allowRefs`, `denyRefs`, `operations` | TS `createSpecVaultHttpHandler`/`vault serve`, Rust `spec-vault serve`, Cloudflare Workers `vault-edge-worker` |
| **`studio`** | `studio:read`, `studio:execute`, `studio:hitl:resume`, `studio:proxy` | `allowWorkspaces`(워크스페이스 목록 필터 + 실행 차단), `operations` | `createStudioFetchHandler`, `studio:serve`, Studio UI(`sessionStorage` Bearer 입력) |
| **`gateway`** | 라우트별 `requiredScopes` | `pathPrefix`(최장 일치), `methods`, `public`(명시적 opt-in), `stripAuthHeaders`, `forwardPrincipalHeaders`, `attenuateDownstream`, `rateLimit`(`429`), 전역/라우트별 `aspects` | `createAuthGateway({ aspects })`, `createAuthGatewayNodeServer`, `startUnifiedAuthGatewayServer({ aspects })`, `gateway:serve` |

---

## 3. AOP 위빙 실전 패턴 (코드 예시)

### 3.1 단일 애스펙트를 함수 · 객체 · MCP 도구 · 파일시스템 · 게이트웨이에 공통 위빙

```ts
import {
  AOP_ORDER,
  createSlidingWindowRateLimitAspect,
  createTelemetryAuditAspect,
  createTimeoutAspect,
  weaveObject,
} from '@oa-sdk/auth-gateway/aop'
import {
  createAuthEngine,
  createAuthGateway,
  createGatewayHttpProxyHandler,
  getJoinPointPrincipal,
  weaveMcpToolHandler,
  type GatewayAspect,
} from '@oa-sdk/auth-gateway'
import {
  createAuthenticatedFilesystem,
  createAuthenticatedFilesystemHttpHandler,
} from '@oa-sdk/authoring-kit/auth'

const auth = createAuthEngine({
  signingKeys: { default: process.env.OA_AUTH_SECRET! },
  issuer: 'oa-platform',
})

// 1. 모든 서피스에서 재사용할 단일 텔레메트리·감사 애스펙트 (핵심 로직 수정 0줄)
const telemetryAspect = createTelemetryAuditAspect({
  id: 'platform:telemetry',
  sink: (event) => {
    console.error(JSON.stringify(event)) // traceId, surface, operation, principalId, durationMs, outcome
  },
})

// 2. 파일시스템에 인증 + 텔레메트리 + 레이트 리미트 위빙
const authFs = createAuthenticatedFilesystem({
  rootDir: '/abs/path/to/workspace',
  engine: auth,
  aspects: [
    telemetryAspect,
    createSlidingWindowRateLimitAspect({ maxRequests: 60, windowMs: 60_000 }),
  ],
})

// 3. 임의의 MCP 도구 핸들러에 인증(_meta 스트리핑) + 레이트 리미트 + 텔레메트리 위빙
const inspectSpecTool = weaveMcpToolHandler(
  'inspect_spec',
  async (sanitizedArgs: { path: string }, ctx) => ({
    checkedBy: ctx.principal.id,
    traceId: ctx.traceId,
    path: sanitizedArgs.path,
  }),
  {
    engine: auth,
    rateLimit: { maxRequests: 30, windowMs: 60_000 },
    telemetrySink: (e) => console.error(JSON.stringify(e)),
  },
)

// 4. 임의 도메인 서비스 객체에 포인트컷 기반 타임아웃·감사 위빙
const wovenService = weaveObject(
  { read: (id: string) => id, write: (id: string) => id },
  {
    surface: 'studio',
    operationPrefix: 'doc.',
    aspects: [
      createTimeoutAspect({ timeoutMs: 5_000, pointcut: { operations: ['doc.write'] } }),
      telemetryAspect,
    ],
  },
)

// 5. 조합형 게이트웨이: 내장 AOP 파이프라인(10→20→30→40→50) + 전역/라우트별 커스텀 애스펙트
const customHeaderAspect: GatewayAspect = {
  id: 'custom:trace-header',
  order: AOP_ORDER.AUDIT,
  around: async (jp, proceed) => {
    const res = await proceed()
    const headers = new Headers(res.headers)
    headers.set('x-trace-id', jp.traceId)
    const principal = getJoinPointPrincipal(jp)
    if (principal) headers.set('x-verified-actor', principal.id)
    return new Response(res.body, { status: res.status, headers })
  },
}

const gateway = createAuthGateway({
  engine: auth,
  rateLimit: { maxRequests: 120, windowMs: 60_000 },
  aspects: [telemetryAspect, customHeaderAspect],
  routes: [
    {
      id: 'fs',
      pathPrefix: '/v1/fs',
      surface: 'filesystem',
      stripPrefix: true,
      handler: createAuthenticatedFilesystemHttpHandler(authFs),
    },
    {
      id: 'upstream-mcp',
      pathPrefix: '/mcp',
      surface: 'mcp',
      methods: ['POST', 'DELETE'],
      attenuateDownstream: true,
      attenuatedTtlSec: 60,
      handler: createGatewayHttpProxyHandler({ targetBaseUrl: 'http://127.0.0.1:8790' }),
    },
  ],
})
// /_gateway/health 는 활성화된 정렬 AOP 애스펙트 목록(aspects: [{ id, order }])을 노출합니다.
```

### 3.2 `qa-sdk` 좌표 비트맵 · 서명 매트릭스 · 2-Pass FSM · Edge Guard 9계층 통합 위빙 (`@oa-sdk/auth-gateway`)

식별자 기반 권한 판정을 외부 DB/ReBAC RPC 없이 O(1)로 1차 차단하고(Pass 1), 명시적으로 `DELEGATED`로 전이된 리소스 인스턴스만 외부 ReBAC(OpenFGA 등)에 위임(Pass 2)하는 패턴을 단일 `createAuthGateway` 안에 선언적으로 결합할 수 있습니다.

```ts
import { createAuthEngine } from '@oa-sdk/auth-gateway/auth'
import {
  createCoordBitmapAspect,
  issueVersionedBitmap,
  ScopedDisjointPermissionIndex,
} from '@oa-sdk/auth-gateway/coord-index'
import {
  AuthzObservationPlane,
  createPass2LifecycleAspect,
  InMemoryResourceLifecycleStore,
} from '@oa-sdk/auth-gateway/fsm'
import { createAuthGateway } from '@oa-sdk/auth-gateway/gateway'
import {
  createMatrixPermissionAspect,
  PermissionMatrixAuthority,
  signPermissionMatrix,
} from '@oa-sdk/auth-gateway/matrix'

// 1. Pass 1-A: qa-sdk 원리 좌표 압축 (샤드 접두사 격리 + Structural-Zero Fail-Closed + WebCrypto 비트맵)
const coordIndex = new ScopedDisjointPermissionIndex({
  scopeNames: ['workspace', 'project'],
  slices: [
    { resourceType: 'document', actions: ['read', 'write', 'delete'] },
    { resourceType: 'mcp-tool', actions: ['list', 'call'] },
  ],
})
const mask = coordIndex.compileMask([
  { scope: 'workspace', resourceType: 'document', action: 'read' },
  { scope: 'project', resourceType: 'document', action: 'write' },
])
const bitmap = await issueVersionedBitmap({
  subjectId: 'user:alice',
  tenantId: 'tenant:acme',
  scopeId: 'ws-1',
  schemaVersion: 'v1',
  version: 1,
  cacheEpoch: 1,
  mask,
  secret: process.env.BITMAP_SECRET!,
})

// 2. Pass 1-B: 서명된 Permission Matrix (O(1) Deny/Allow 인덱스 + 변조 시 503 Fail-Closed)
const signedMatrix = await signPermissionMatrix(
  {
    version: 1,
    cacheEpoch: 1,
    updatedAt: new Date().toISOString(),
    entries: [
      { role: 'editor', resourceType: 'document', action: 'read', effect: 'allow' },
      { role: 'editor', resourceType: 'document', action: 'delete', effect: 'deny' },
    ],
  },
  process.env.MATRIX_SECRET!,
)
const matrixAuthority = new PermissionMatrixAuthority({
  secret: process.env.MATRIX_SECRET!,
  previousSecrets: [process.env.MATRIX_SECRET_PREV!], // 무중단 키 회전
})
await matrixAuthority.loadSignedDocument(signedMatrix)

// 3. Pass 2: 단방향 3-State 리소스 수명주기 FSM (UNREGISTERED → REGISTERED → DELEGATED) + #20 관측 평면
const lifecycleStore = new InMemoryResourceLifecycleStore()
lifecycleStore.transition({
  tenantId: 'tenant:acme',
  resourceType: 'document',
  resourceId: 'doc-secret-1',
  nextState: 'REGISTERED',
})
lifecycleStore.transition({
  tenantId: 'tenant:acme',
  resourceType: 'document',
  resourceId: 'doc-secret-1',
  nextState: 'DELEGATED', // 이 인스턴스만 외부 ReBAC(OpenFGA) 조회 허용
})
const observationPlane = new AuthzObservationPlane({ capacity: 4096 })

// 4. 단일 createAuthGateway에 9계층 전체 위빙 (10→12→15→20→22→25→30→40→50)
const gateway = createAuthGateway({
  engine: createAuthEngine({ signingKeys: { default: process.env.OA_AUTH_SECRET! } }),
  edgeGuard: {
    blockPublicDcr: true,
    allowedMethods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedOrigins: ['https://app.example.com'],
    resourceUri: 'https://api.example.com',
  },
  observationPlane, // Order 12 (AOP_ORDER.OBSERVE): 모든 조기 차단 포함 전 계층 기록
  aspects: [
    createCoordBitmapAspect({
      index: coordIndex,
      secret: process.env.BITMAP_SECRET!,
      resolveBitmap: () => bitmap,
      resolveQuery: () => ({ scope: 'workspace', resourceType: 'document', action: 'read' }),
    }),
    createMatrixPermissionAspect({
      authority: matrixAuthority,
      enforcement: 'deny-block',
      resolveQuery: (jp) => ({
        role: 'editor',
        resourceType: 'document',
        action: jp.input.method === 'DELETE' ? 'delete' : 'read',
      }),
    }),
    createPass2LifecycleAspect({
      store: lifecycleStore,
      resolveResource: (jp) => ({
        tenantId: jp.tenant ?? 'tenant:acme',
        resourceType: 'document',
        resourceId: jp.meta.url.pathname.split('/').pop() ?? 'root',
        action: 'read',
      }),
      evaluateInstance: async ({ subjectId, resourceId }) => ({
        allowed: subjectId === 'user:alice' && resourceId === 'doc-secret-1',
        reason: 'OpenFGA tuple check',
      }),
    }),
  ],
  routes: [
    {
      id: 'docs',
      pathPrefix: '/api/v1/docs',
      surface: 'studio',
      handler: () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    },
  ],
})

// #20 비순환 관측 감사: 0-RPC 계층에서 ReBAC 누수가 0건인지 및 직교성 드리프트(Cramér's V) 상시 점검
const leakReport = observationPlane.detectStructuralZeroLeaks()
const driftReport = observationPlane.analyzeOrthogonality({ rowDimension: 'surface' })
```

### 3.3 변동성 기반 다계층 비트맵 운영 (`LayeredBitmapManager` — Cold / Warm / Hot / 1초 Ephemeral 자동 갱신)

거의 변하지 않는 기본 권한(`baseline`, Cold 6시간)과 자주 바뀌는 임시 권한(`overlay`, Warm 5분)·세션 상한(`ceiling`, Warm 5분)·긴급 회수(`revocation`, Hot 30초)·**초단기 1초 리스/특정 시각 마감(`lease`, Ephemeral `1_000ms` 또는 `expiresAtMs`)**을 분리하면, 1초마다 만료·갱신이 일어나거나 긴급 회수가 발생해도 **Cold 비트맵을 전혀 재발급하지 않고** 해당 티어 1개만 Single-Flight로 자동 갱신할 수 있습니다 ([상세 설계 원리](../concepts/auth-gateway-principles.md#35-다계층-비트맵-관리-체계-layeredbitmapmanager--cold--warm--hot--ephemeral-변동성-분리)).

```ts
import {
  createLayeredCoordBitmapAspect,
  createStandardBitmapTiers,
  LayeredBitmapManager,
  ScopedDisjointPermissionIndex,
  type LayeredBitmapBundle,
} from '@oa-sdk/auth-gateway/coord-index'

const index = new ScopedDisjointPermissionIndex({
  serviceId: 'docs-platform',
  schemaVersion: 'docs-v1',
  surfaces: ['api', 'mcp'],
  resources: [
    { resourceType: 'document', actions: ['read', 'write', 'delete', 'export'] },
    { resourceType: 'tool', actions: ['list', 'call'] },
  ],
})

const bitmapManager = new LayeredBitmapManager({
  index,
  tiers: createStandardBitmapTiers({
    baselineTtlMs: 6 * 60 * 60 * 1000, // Cold 6h
    overlayTtlMs: 5 * 60 * 1000,       // Warm 5m
    ceilingTtlMs: 5 * 60 * 1000,       // Warm 5m
    revocationTtlMs: 30_000,           // Hot 30s
    ephemeralLease: true,              // Ephemeral 1s lease (strict graceWindowMs=0)
    ephemeralTtlMs: 1_000,
    revocationSecret: process.env.HOT_REVOCATION_SECRET!, // 티어별 독립 서명 키 가능
  }),
  defaultSecret: process.env.BITMAP_SECRET!,
})

// 1. 최초 발급: Cold baseline은 6시간 캐시, Ephemeral lease는 1초(또는 특정 시각 expiresAtMs)로 분리 발급
let bundle: LayeredBitmapBundle = {
  subjectId: 'user:alice',
  org: 'org-acme',
  layers: {
    baseline: await bitmapManager.issueTierBitmap({
      tierId: 'baseline',
      org: 'org-acme',
      grants: [
        { surface: 'api', resourceType: 'document', action: 'read' },
        { surface: 'api', resourceType: 'document', action: 'write' },
      ],
    }),
    lease: await bitmapManager.issueTierBitmap({
      tierId: 'lease',
      org: 'org-acme',
      expiresAtMs: Date.now() + 1_000, // 특정 시각(1초 뒤) 정확 만료
      grants: [
        { surface: 'api', resourceType: 'document', action: 'read' },
        { surface: 'api', resourceType: 'document', action: 'write' },
      ],
    }),
  },
}

// 2. AOP 게이트웨이에 Single-Flight 자동 갱신 연결 (AOP_ORDER.PASS1_MATRIX = 22)
//    - 1초 만료 시 동시 요청 50건이 몰려도 fetchTier('lease') 1회로 병합 (Cold baseline 호출 0회)
//    - 만료 250ms 전(expiring_soon)에는 비동기 백그라운드 선제 갱신으로 0ms 블로킹
const layeredAspect = createLayeredCoordBitmapAspect({
  manager: bitmapManager,
  resolveBundle: () => bundle,
  fetchTier: async (ctx) =>
    bitmapManager.issueTierBitmap({
      tierId: ctx.tierId, // 'lease' 또는 'revocation'만 들어옴 (Cold 'baseline'은 미호출)
      org: ctx.org,
      grants: [{ surface: 'api', resourceType: 'document', action: 'read' }],
    }),
  onBundleUpdated: (_jp, nextBundle) => {
    bundle = nextBundle
  },
  resolveQuery: (jp) => ({
    org: jp.tenant ?? 'org-acme',
    surface: 'api',
    resourceType: 'document',
    action: jp.input.method === 'POST' ? 'write' : 'read',
  }),
})
```

---

## 4. CLI 토큰 발급 · 검증 · 정책 검사 (`oa-authoring auth`)

원문 시크릿은 커맨드라인 인자(`argv`)에 절대 전달하지 않고 환경 변수 이름(`--secret-env`, `--token-env`)으로만 참조합니다.

```bash
export OA_AUTH_SECRET="<strong-32byte-hmac-secret>"

# 1. 서명 능력 토큰 발급 (파일시스템 + MCP 읽기 전용 + 5분 TTL)
export OA_AUTH_TOKEN="$(node packages/authoring-kit/dist/cli/index.js auth issue \
  --secret-env OA_AUTH_SECRET \
  --sub agent:reviewer \
  --scopes fs:read,fs:scan,mcp:connect,mcp:tools:list,mcp:tools:call:list_agents \
  --surfaces filesystem,mcp \
  --allow-paths 'docs/**,schemas/**' \
  --deny-paths 'docs/private/**' \
  --allow-tools list_agents,get_agent \
  --workspace-policy read-only \
  --ttl 300)"

# 2. 클레임 디코딩(비검증 진단) 및 서명·스코프 검증
node packages/authoring-kit/dist/cli/index.js auth inspect --token-env OA_AUTH_TOKEN --json
node packages/authoring-kit/dist/cli/index.js auth verify \
  --token-env OA_AUTH_TOKEN \
  --secret-env OA_AUTH_SECRET \
  --surface mcp \
  --scope mcp:tools:call:list_agents \
  --json

# 3. oa-auth-policy/v1 정책 파일 정적 검증 (선언형 AOP aspects 규칙 포함)
node packages/authoring-kit/dist/cli/index.js auth check-policy --policy ./auth-policy.json --json

# 4. 인증 부착 워크스페이스 스캔 (allowPaths/denyPaths 자동 강제)
node packages/authoring-kit/dist/cli/index.js scan \
  --dir examples/authoring-oa-sdk/agent-catalog \
  --auth-secret-env OA_AUTH_SECRET \
  --token-env OA_AUTH_TOKEN \
  --json
```

---

## 5. 통합 멀티서피스 게이트웨이 & 개별 서버 기동

모든 서버 CLI는 동일한 3종 인증 플래그(`--auth-env <ENV>`, `--auth-secret-env <ENV>`, `--auth-policy <file>`)를 지원하며, 지정된 환경 변수가 비어 있거나 누락되면 **fail-closed로 즉시 종료**합니다.

```bash
export OA_AUTH_SECRET="<strong-32byte-hmac-secret>"

# 1. 통합 멀티서피스 게이트웨이 기동 (Studio + MCP + Spec Vault + Filesystem + CLI를 단일 포트 8795로 통합)
#    인증 플래그 없이 실행 시 fail-closed 거부
cd examples/authoring-oa-sdk/spec-ops-agent-evals
pnpm run gateway:serve -- \
  --host 127.0.0.1 \
  --port 8795 \
  --auth-secret-env OA_AUTH_SECRET \
  --vault-dir ../agent-catalog \
  --fs-root ../agent-catalog \
  --enable-cli \
  --rate-limit-max 120 \
  --rate-limit-window-ms 60000

# 게이트웨이 헬스(활성 AOP 애스펙트 목록 포함) 및 현재 호출자 신원 확인(시크릿 비노출)
curl -s http://127.0.0.1:8795/_gateway/health
curl -s -H "Authorization: Bearer $OA_AUTH_TOKEN" http://127.0.0.1:8795/_gateway/whoami

# 2. 개별 서버에 직접 인증 부착
pnpm run studio:serve -- --port 8788 --auth-secret-env OA_AUTH_SECRET
pnpm run mcp:serve:http -- --port 8790 --auth-secret-env OA_AUTH_SECRET
pnpm run acp:serve -- --agent-id AGENT-ARCHITECTURE-REVIEWER --auth-secret-env OA_AUTH_SECRET

# 3. TS / Rust Spec Vault & Rust STDIO MCP (동일 oa1.* 토큰 와이어 호환)
node ../../../packages/authoring-kit/dist/cli/index.js vault serve \
  --vault-dir /path/to/.spec-vault --port 8789 --auth-secret-env OA_AUTH_SECRET

../../../crates/spec-vault-rs/target/debug/spec-vault serve \
  --vault-dir /path/to/.spec-vault --port 8789 --auth-secret-env OA_AUTH_SECRET

../../../crates/spec-vault-rs/target/debug/spec-vault mcp \
  --workspace /path/to/workspace --auth-secret-env OA_AUTH_SECRET
```

### Cloudflare Edge Worker (`vault-edge-worker`) 엣지 인증

`examples/authoring-oa-sdk/vault-edge-worker`는 정적 `VAULT_TOKEN`뿐 아니라 `VAULT_SIGNING_SECRET` 또는 `VAULT_AUTH_POLICY_JSON` 시크릿을 지원합니다.

- 세 시크릿 모두 미설정 시 `HTTP 503 VAULT_TOKEN_NOT_CONFIGURED`로 fail-closed 차단합니다.
- `oa1.*` 토큰 사용 시 Durable Object를 깨우기 **이전** 워커 라우터 단계에서 서명·만료·`X-Vault-Key`(`allowVaultKeys`/`tenants`)·오퍼레이션을 선검증합니다.
