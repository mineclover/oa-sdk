# `@oa-sdk/auth-gateway`

순수 Web Standard AOP 합성 커널(`./aop`), `qa-sdk` 원리 기반 좌표 압축·비트맵 권한 엔진(`./coord-index`), 서명된 Permission Matrix(`./matrix`), 2-Pass 리소스 수명주기 FSM & `#20` 비순환 관측 평면(`./fsm`), Edge 보안 가드(`./edge-guard`), 범용 멀티서피스 인증 엔진(`./auth`), 그리고 AOP 기반 조합형 게이트웨이(`./gateway`, `./node`)를 제공하는 독립 패키지입니다.

- 설계 · 수학적 원리 정본: [AOP 인증 · 좌표 비트맵 · 서명 매트릭스 · 2-Pass FSM & 게이트웨이 설계 원리](../../docs/concepts/auth-gateway-principles.md)
- 표준 운영 가이드: [AOP 인증 · 매트릭스 · 좌표 비트맵 & 조합형 게이트웨이 가이드](../../docs/guides/orchestration-auth-and-gateway.md)
- 라이브러리 진입점 지도: [Library Entrypoints](../../docs/guides/library-entrypoints.md)
- API 정본 인덱스: [API Index](../../docs/internal/api-index.md)

## 서브패스 엔트리포인트

| 서브패스 | 런타임 | 핵심 역할 |
| :--- | :--- | :--- |
| `@oa-sdk/auth-gateway` | Node / Full | 전체 공개 배럴 (`./edge` + `./node`) |
| `@oa-sdk/auth-gateway/aop` | Pure Web Standard (0 `node:*`, 0 `Buffer`) | 도메인 중립 AOP 커널 (`AOP_ORDER`, `matchesPointcut`, `createAspectWeaver`, `weaveFunction`/`Object`/`FetchHandler`, RateLimit·Telemetry·Timeout·SecurityHeaders) |
| `@oa-sdk/auth-gateway/coord-index` | Pure Web Standard | `qa-sdk` 원리 좌표 압축 (`WeightedIndex`, `DisjointUnionIndex`, `PartialBinder`, `ScopedDisjointPermissionIndex`, WebCrypto `VersionedBitmap`, `createCoordBitmapAspect`) + Cold/Warm/Hot 다계층 비트맵 관리 (`LayeredBitmapManager`, `createStandardBitmapTiers`, `createLayeredCoordBitmapAspect`) |
| `@oa-sdk/auth-gateway/matrix` | Pure Web Standard | 서명 Permission Matrix (`signPermissionMatrix`, `verifyPermissionMatrix`, `compileMatrixDenyIndex`, `previewMatrixDiff`, `PermissionMatrixAuthority`, `createMatrixPermissionAspect`) |
| `@oa-sdk/auth-gateway/fsm` | Pure Web Standard | 2-Pass 단방향 3-State FSM (`UNREGISTERED → REGISTERED → DELEGATED`), 외부 ReBAC/OpenFGA 훅 (`createPass2LifecycleAspect`), `#20` 비순환 관측 평면(`AuthzObservationPlane`, Structural-Zero 누수 탐지, Cramér's V 직교성) |
| `@oa-sdk/auth-gateway/edge-guard` | Pure Web Standard | Edge 보안 가드 (`createEdgeAuthzGuard`, `createEdgeGuardAspect` — 이중 슬래시 정규화, 스캐너/DCR 차단, MCP Origin DNS-Rebinding 방어, RFC 9728 PRM 직서빙) |
| `@oa-sdk/auth-gateway/auth` | Pure Web Standard | 멀티서피스 `AuthEngine`, `oa1.*` HMAC-SHA256 능력 토큰(RFC 4648 §3.5 비가변성), 단조 축소(Attenuation), 보안 애스펙트(`createAuthAspect`, `createMcpAuthAspect`, `weaveMcpToolHandler`) |
| `@oa-sdk/auth-gateway/gateway` | Pure Web Standard | AOP 9계층 조합형 멀티서피스 게이트웨이 (`createAuthGateway`, `createGatewayHttpProxyHandler`, `createGatewayHeaderSanitizationAspect`) |
| `@oa-sdk/auth-gateway/edge` | Pure Web Standard | Workers / DO / Browser WASM / Deno / Bun 공용 통합 순수 번들 |
| `@oa-sdk/auth-gateway/node` | Node.js | `createAuthGatewayNodeServer`, `loadAuthPolicyFile`, `createAuthEngineFromCliFlags`, `authorizeCliInvocation` |

## AOP 실행 우선순위 밴드 (`AOP_ORDER`)

```text
10  ENVELOPE       -> gateway:security-headers (방어적 HTTP 보안 헤더)
12  OBSERVE        -> gateway:observation (외곽 `#20` 비순환 passLayer·rebacCalled 관측 · 모든 조기 차단 포착)
15  EDGE_GUARD     -> edge:guard (경로 정규화 · 스캐너/DCR 차단 · MCP Origin · RFC 9728 PRM)
20  AUTH           -> gateway:auth (Bearer / API-Key / oa1.* 서명 검증 · 스코프/서피스 ACL)
22  PASS1_MATRIX   -> pass1:coord-bitmap · pass1:permission-matrix (O(1) 0-RPC 비트맵·매트릭스 판정)
25  PASS2_INSTANCE -> pass2:lifecycle-fsm (UNREGISTERED/REGISTERED 0-RPC · DELEGATED ReBAC Fail-Closed)
30  RATE_LIMIT     -> gateway:rate-limit (주체별 슬라이딩 윈도우 429 Retry-After)
40  SANITIZE       -> gateway:header-sanitization (스푸핑 헤더 제거 · 검증된 신원 헤더 주입)
50  ATTENUATION    -> gateway:attenuation (단조 축소 oa1.* 자식 토큰 발급)
60  AUDIT          -> aop:telemetry-audit · auth:audit (인가 통과 후 실행 감사 · BLAKE3 지문 기록)
70  TIMEOUT        -> aop:timeout (504 실행 시간 제한)
100 DEFAULT        -> 사용자 정의 커스텀 애스펙트
```
