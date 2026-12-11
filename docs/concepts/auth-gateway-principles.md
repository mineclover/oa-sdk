# AOP 인증 · 좌표 비트맵 · 서명 매트릭스 · 2-Pass FSM & 게이트웨이 설계 원리

이 문서는 독립 순수 Web Standard 라이브러리 [`@oa-sdk/auth-gateway`](../../packages/auth-gateway/README.md)의 **수학적·구조적 동작 원리와 보안 불변식**을 설명하는 개념 정본입니다. 실전 코드 적용과 서버 기동 절차는 [AOP 인증 · 매트릭스 · 좌표 비트맵 & 조합형 게이트웨이 가이드](../guides/orchestration-auth-and-gateway.md)를, 전체 심볼 목록은 [API Index](../internal/api-index.md#auth-gateway-oa-sdkauth-gateway)를 참조하십시오.

---

## 1. 해결하려는 문제: 인가 지연·장애 전파·조합 폭발의 삼중 딜레마

API·MCP·CLI·파일시스템·Spec Vault·Studio가 공존하는 멀티서피스 게이트웨이에서 전통적인 인가 설계는 세 가지 극단 사이에서 충돌합니다.

| 기존 방식 | 강점 | 구조적 한계 |
| :--- | :--- | :--- |
| **단순 JWT/RBAC만 사용** | 네트워크 0-RPC, 초저지연 | 인스턴스별 위임(예: 특정 문서 1건 공유), 즉시 폐기, 리소스별 상이한 액션 집합 표현이 어려움 |
| **모든 요청에 외부 ReBAC(OpenFGA/SpiceDB) 호출** | 세밀한 관계 기반 권한(인스턴스 단위) | 모든 스캐너·오류·일반 요청마다 RPC 지연과 장애 전파(Blast Radius) 발생 |
| **직교 곱(Cartesian Product) 권한 테이블** | 구현 단순 | 리소스 타입마다 유효한 액션이 다른데 모든 조합을 평면화하면 무효 조합이 공간을 오염시키고 오설정을 유발 |

`@oa-sdk/auth-gateway`는 이 문제를 **4가지 원리의 직교 합성**으로 해결합니다.

1. **AOP 양파 파이프라인 (`AOP_ORDER`)**: 보안·관측·권한·감사를 핵심 비즈니스 로직에서 완전히 분리해 실행 순서를 결정론적으로 고정합니다.
2. **2-Pass 0-RPC 우선 인가 (`Pass 1 → Pass 2`)**: 전체 트래픽의 대부분을 차지하는 Edge 위협·역할/스코프 거부·미등록/정적 리소스를 외부 ReBAC 호출 **0회**로 O(1) 처리하고, 명시적으로 위임된 인스턴스(`DELEGATED`)만 외부 ReBAC으로 보냅니다.
3. **`qa-sdk` 좌표 압축 + 합타입(Disjoint Union) + Structural-Zero**: 유효한 `(scope, resourceType, action)` 조합만 밀집 정수 주소로 매핑해 미선언 조합이 구조적으로 0(거부)이 되도록 강제합니다.
4. **`#20` 비순환 관측 평면**: 인가 결정과 독립된 외곽 관측 계층(`OBSERVE = 12`)에서 `passLayer`와 `rebacCalled`를 따로 기록해 0-RPC 누수와 통계적 직교성 드리프트(Cramér's V)를 상시 감사합니다.

---

## 2. 원리 1 — AOP 양파 모델과 `OBSERVE (12)` vs `AUDIT (60)`의 물리적 분리

[`aop.ts`](../../packages/auth-gateway/src/aop.ts)의 `createAspectWeaver`는 애스펙트를 `order` 오름차순으로 정렬해 **양파(Onion) 구조**로 합성합니다. 낮은 숫자가 바깥쪽 껍질이며, `before`·`around` 진입은 오름차순으로, `afterReturning`·`afterThrowing`·`afterFinally` 해제는 역순으로 실행됩니다.

```mermaid
flowchart LR
  REQ["Inbound Request"] --> O10["10 ENVELOPE<br/>Security Headers"]
  O10 --> O12["12 OBSERVE (failOpen)<br/>#20 Non-Circular Recorder"]
  O12 --> O15["15 EDGE_GUARD<br/>Path · Scanner · DCR · Origin · PRM"]
  O15 --> O20["20 AUTH<br/>oa1.* / Bearer / Scope / Tenant"]
  O20 --> O22["22 PASS1_MATRIX<br/>O(1) Coord Bitmap & Signed Matrix<br/>(0 ReBAC RPC)"]
  O22 --> O25["25 PASS2_INSTANCE<br/>3-State FSM & DELEGATED ReBAC"]
  O25 --> O30["30 RATE_LIMIT<br/>Sliding Window 429"]
  O30 --> O40["40 SANITIZE<br/>Strip Spoofed Headers"]
  O40 --> O50["50 ATTENUATION<br/>Monotonic oa1.* Child Token"]
  O50 --> O60["60 AUDIT (failOpen)<br/>Post-Auth Business Telemetry"]
  O60 --> O70["70 TIMEOUT<br/>504 Guard"]
  O70 --> TGT["Core Domain Target"]
```

### 왜 관측(`OBSERVE = 12`)과 실행 감사(`AUDIT = 60`)를 분리하는가?

- **양파의 물리 법칙**: `EDGE_GUARD(15)`, `AUTH(20)`, `PASS1_MATRIX(22)`, `PASS2_INSTANCE(25)` 중 어느 하나라도 요청을 조기 차단(short-circuit `Response` 반환 또는 예외 `throw`)하면, 그보다 **안쪽**에 있는 `AUDIT(60)` 애스펙트에는 아예 진입조차 하지 않습니다.
- 따라서 **모든 계층의 조기 차단·예외까지 빠짐없이 포착해야 하는 `#20` 관측 평면**은 반드시 방어선 바깥쪽인 **`OBSERVE = 12`**에 위치해야 합니다. 반면 **`AUDIT = 60`**은 모든 인가·할당량·헤더 정제를 통과해 실제 비즈니스 로직을 호출하는 요청만 기록합니다.
- **실패 모드 불변식**: 모든 보안 애스펙트(`10`, `15`, `20`, `22`, `25`, `30`, `40`, `50`, `70`)는 기본 `failOpen: false`(Fail-Closed)로 동작해 애스펙트 내부 오류 시 타깃 실행을 즉시 차단합니다. 오직 관측/텔레메트리(`12`, `60`)만 명시적 `failOpen: true`로 비즈니스 경로를 깨뜨리지 않습니다.
- **제로-의존 커널 설계**: `AopJoinPoint`는 인증 엔진 타입에 의존하지 않고 문자열 `principalId`와 일반 맵 `attributes`만 보유합니다. 덕분에 `./aop` 서브패스는 외부 런타임 의존성 0개로 유지되며, `createSlidingWindowRateLimitAspect`·`createTelemetryAuditAspect`를 인증 모듈 없이도 독립 재사용할 수 있습니다.

---

## 3. 원리 2 — `qa-sdk` 좌표 압축 · 합타입 비트맵 & Structural-Zero (`./coord-index`)

[`coord-index.ts`](../../packages/auth-gateway/src/coord-index.ts)는 `qa-sdk`의 다차원 좌표 압축 원리를 순수 Web Standard(`Uint8Array` + WebCrypto)로 옮겨, 문자열 규칙 순회 대신 **정수 1회 덧셈 + 비트 1회 연산($O(1)$)**으로 Pass-1 권한을 판정합니다.

### 3.1 혼합 기수 좌표 압축 (`WeightedIndex`)

축 형상(Shape)이 $S = (s_0, s_1, \dots, s_{k-1})$일 때, 각 축의 가중치(Stride)는 뒤쪽 축 크기들의 곱으로 미리 계산됩니다.

$$
w_i = \prod_{j=i+1}^{k-1} s_j, \qquad N = \prod_{j=0}^{k-1} s_j
$$

1-based 좌표 $c = (c_0, c_1, \dots, c_{k-1})$ ($1 \le c_i \le s_i$)의 0-based 평탄 정수 주소와 역변환은 일대일 전단사(Bijection)입니다.

$$
\text{addr}(c) = \sum_{i=0}^{k-1} (c_i - 1) \cdot w_i, \qquad c_i = \left\lfloor \frac{\text{rem}_i}{w_i} \right\rfloor + 1
$$

이 평탄 주소 $\text{addr} \in [0, N-1]$는 `Uint8Array` 비트마스크의 단일 비트로 즉시 매핑됩니다.

- 바이트 위치: `byteIdx = addr >>> 3`
- 비트 마스크: `bitMask = 1 << (addr & 7)`
- 따라서 **1,024개의 세분화된 권한 조합이 단 128바이트**의 비트맵으로 압축되며, 권한 조회는 메모리 1바이트 참조로 끝납니다.

### 3.2 합타입(`DisjointUnionIndex`)과 샤드 격리(`ScopedDisjointPermissionIndex`)

서로 다른 리소스 타입은 유효한 액션 집합이 다릅니다(예: `document`에는 `read/write/delete`만 있고, `mcp-tool`에는 `list/call`만 있음). 이를 단순 직교 곱으로 펼치면 `document × call` 같은 무효 좌표가 생깁니다.

```text
DisjointUnionIndex (1개 Scope 슬라이스 내부 — 합타입 오프셋 배치)
┌─────────────────────────────────┬──────────────────────────────┐
│ variant 0: document (offset=0)  │ variant 1: mcp-tool (off=3)  │
│ [0:read] [1:write] [2:delete]   │ [3:list] [4:call]            │
└─────────────────────────────────┴──────────────────────────────┘
  variantTotalBits = 5

ScopedDisjointPermissionIndex (Scope 샤드 접두사 격리)
┌───────────────────────────┬───────────────────────────┐
│ scope 0: workspace (0..4) │ scope 1: project (5..9)   │
│ base = 0 * 5 = 0          │ base = 1 * 5 = 5          │
└───────────────────────────┴───────────────────────────┘
  totalBits = scopeCount * variantTotalBits = 10 bits (2 bytes)
```

- **Structural-Zero Fail-Closed**: 스키마에 선언되지 않은 `scope`, `resourceType`, `action` 조합(예: `document × call`)은 주소 변환 단계에서 즉시 `undefined`가 되며, 비트 조회 자체가 수행되지 않고 **`STRUCTURAL_ZERO`로 즉시 거부(Fail-Closed)**됩니다.
- **샤드 격리**: `workspace` 스코프의 비트는 `[0..4]`, `project` 스코프의 비트는 `[5..9]`에 물리적으로 분리되므로 스코프 간 비트 충돌이나 권한 누수가 구조적으로 불가능합니다.

### 3.3 부분 바인딩 (`PartialBinder`)

한 요청 안에서 여러 액션을 연속 검사해야 할 때(예: UI 버튼 활성화 여부나 MCP `tools/list` 필터링), `createPartialBinder`는 고정된 축(예: `scope`, `resourceType`)의 기저 오프셋 $b$를 한 번만 계산해 두고, 나머지 자유 축의 좌표만 더해 $O(1)$로 각 비트를 판정합니다.

### 3.4 WebCrypto HMAC-SHA256 `VersionedBitmap`

비트맵은 토큰·세션·엣지 캐시에 실어 보낼 수 있도록 **도메인 분리 정규 서명 문자열**로 HMAC-SHA256 서명됩니다.

- 서명 입력에는 `version`, `cacheEpoch`, `schemaVersion`, `subjectId`, `tenantId`, `scopeId`, `issuedAt`, `expiresAt`, `totalBits`, `maskB64`가 모두 포함됩니다.
- **이중 키 회전(`previousSecrets`)**: 새 시크릿으로 즉시 발급을 전환하면서 이전 시크릿을 검증 목록에 남겨 무중단 키 회전을 수행합니다.
- **즉시 무효화(`expectedCacheEpoch`)**: 대규모 정책 변경이나 사고 대응 시 `cacheEpoch`를 1 올리면 기존에 발급된 모든 하위 에포크 비트맵이 TTL 만료 전에도 즉시 거부(`STALE_CACHE_EPOCH`)됩니다.

### 3.5 다계층 비트맵 관리 체계 (`LayeredBitmapManager` — Cold / Warm / Hot / Ephemeral 변동성 분리)

단일 비트맵에 "거의 안 바뀌는 기본 역할 권한(6시간)"과 "1초 뒤 또는 특정 시각(`expiresAtMs`)에 정확히 만료되는 초단기 리스·긴급 회수"를 함께 구워 넣으면, 1초마다 혹은 긴급 회수 1건마다 전체 사용자의 대용량 비트맵을 재컴파일·재서명·재배포해야 하는 **캐시 무효화 폭풍(Invalidation Storm)**이 발생합니다.

[`LayeredBitmapManager`](../../packages/auth-gateway/src/coord-index.ts)는 비트맵을 **수직 변동성 계층(Cold / Warm / Hot / Ephemeral)**과 **수평 도메인 샤드(`serviceId`)**의 2차원 체계로 분리해 업데이트 비용을 최소화합니다.

```mermaid
flowchart LR
  subgraph TIERS["독립 수명주기 · 독립 cacheEpoch · 독립 서명 키 · 단일 비행 갱신"]
    C["Cold: baseline (allow)<br/>TTL 6h · 거의 무변경<br/>org/plan/role 기본 권한"]
    W1["Warm: overlay (allow)<br/>TTL 5m · 주기 갱신<br/>임시 프로젝트/JIT 위임"]
    W2["Warm: ceiling (ceiling)<br/>TTL 5m · 상한 제한<br/>세션/에이전트 감쇠 상한"]
    E["Ephemeral: lease (ceiling)<br/>TTL 1s 또는 절대 expiresAtMs<br/>초단기 실시간 리스 · Single-Flight"]
    H["Hot: revocation (deny)<br/>TTL 30s · 즉시 에포크 범프<br/>긴급 회수 · 킬스위치"]
  end

  C --> OR["Bitwise OR<br/>allowMask"]
  W1 --> OR
  OR --> AND["Bitwise AND<br/>cappedAllow"]
  W2 --> AND
  E --> AND
  AND --> SUB["Bitwise AND-NOT (& ~deny)<br/>effectiveMask (O(1) 캐시)"]
  H --> SUB
```

| 표준 티어 (`createStandardBitmapTiers`) | 변동성 | 비트 대수 (`effect`) | 기본 TTL | 필수 여부 | 운영 갱신 방식 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`baseline`** | **Cold** | `allow` (OR) | 6시간 | 필수 (`401`) | 역할·플랜 변경 시에만 드물게 재발급; 엣지/클라이언트에 장기 캐시 |
| **`overlay`** | **Warm** | `allow` (OR) | 5분 | 선택 | 임시 프로젝트·JIT 승격 부여 시 `overlay` 1개만 부분 재발급 (`patchBundleLayer`) |
| **`ceiling`** | **Warm** | `ceiling` (AND) | 5분 | 선택 | 세션·하위 에이전트 상한 축소; `baseline`/`overlay`를 건드리지 않고 비트 AND로 단조 제한 |
| **`revocation`** | **Hot** | `deny` (AND-NOT) | 30초 | 선택/엄격 시 필수 (`503`) | 사고·즉시 회수 시 `bumpTierEpoch('revocation')`만으로 **Cold 캐시 무효화 없이** 즉시 차단 |
| **`lease`** *(선택: `ephemeralLease: true`)* | **Ephemeral** | `ceiling` (AND) | **1초** (`1_000ms`) 또는 절대 `expiresAtMs` | 필수 (`401`, `graceWindowMs: 0`) | 1초 만료·특정 시각 정확 마감(`now >= expiresAtMs` 즉시 차단); **Single-Flight 자동 갱신**으로 동시 요청 N건을 1회 갱신으로 병합하며 Cold `baseline` 무접촉 |

#### 유효 비트마스크 합성 공식

$$
\text{effective} = \Bigl(\bigl(\bigvee_{t \in \text{allow}} M_t\bigr) \;\land\; \bigl(\bigwedge_{t \in \text{ceiling}} M_t\bigr)\Bigr) \;\land\; \neg\bigl(\bigvee_{t \in \text{deny}} M_t\bigr)
$$

#### 6대 운영 · 보안 보장

1. **교차 티어 치환 방어 (`#tier=<id>` 도메인 분리)**: 각 티어의 서명 접두사는 `shard:<service>[::<org>]#tier=<tierId>`로 고정되어 HMAC-SHA256에 포함됩니다. 따라서 동일한 시크릿을 쓰더라도 공격자가 유효한 `overlay` 비트맵을 `baseline`이나 `revocation` 슬롯에 끼워 넣는 치환 공격이 `SHARD_SCOPE_MISMATCH`로 즉시 차단됩니다.
2. **독립 `cacheEpoch` & 독립 키 회전**: `bumpTierEpoch('revocation')`을 호출해도 `baseline`(Cold)과 `overlay`(Warm)의 에포크는 변하지 않으며, 게이트웨이는 `HTTP 401` 응답 본문에 `tierId: "revocation"`을 명시해 클라이언트가 **오직 만료/스테일된 티어 1개만 선택 재발급**하도록 유도합니다.
3. **1초 만료 · 특정 시각 마감(`expiresAtMs`) + Single-Flight 자동 갱신 (`resolveBundleWithRefresh`)**:
   - `issueTierBitmap({ tierId: 'lease', expiresAtMs })`는 상대 TTL뿐 아니라 절대 마감 시각(밀리초 정밀도)을 직접 고정하며, 마감 도달 즉시 만료됩니다.
   - 만료 시점에 동시 요청 50건이 몰려도 `(org, subjectId, tierId, minCacheEpoch)` 키 기준 **단일 비행(Single-Flight) Promise 1회로 병합**해 Thundering Herd를 차단하며, 만료 직전(`refreshAheadMs`)에는 현재 요청을 블로킹하지 않고 백그라운드로 선제 갱신합니다.
4. **사전 선택적 갱신 계획 (`planRefresh`)**: 0-WebCrypto 비용으로 각 티어의 잔여 TTL(`refreshAheadMs`)과 에포크를 동기 검사해 `tiersToRefresh`에 갱신이 필요한 티어 ID만 반환합니다(신선한 Cold `baseline`은 제외).
5. **유계 O(1) 합성 캐시 (`maxCacheEntries`)**: 검증된 `(서명 + 에포크 + 만료시각)` 지문(Fingerprint)을 키로 합성 결과 `effectiveMask`를 메모이제이션하므로, 티어가 바뀌지 않는 한 반복 요청은 WebCrypto HMAC 호출 0회로 O(1) 판정됩니다.
6. **원인별 거부 코드 분리 & `graceWindowMs` 엄격 제어**: 거부 시 `BITMAP_PERMISSION_DENIED` · `BITMAP_DENIED_BY_CEILING` · `BITMAP_DENIED_BY_REVOCATION` · `STRUCTURAL_ZERO`를 정확히 구분합니다. 기본 `graceWindowMs = 0`으로 만료된 1초 리스나 Hot 피드는 장애 시 절대 허용하지 않고 즉시 Fail-Closed 차단하며, 명시적으로 `graceWindowMs > 0`을 설정한 Cold/Warm 티어만 상류 일시 장애 시 유계 유예(SWR)를 허용합니다.

### 3.6 언제 비트맵을 쓰고, 언제 쓰지 말아야 하는가 ($R / W$ 트레이드오프)

비트맵은 본질적으로 **"미리 전부 계산해서 압축해 둔 읽기 전용 스냅샷(Pre-computed Read Snapshot)"**입니다. 따라서 비트맵 채택의 결정 기준은 변경 빈도($W$) 단독이 아니라 **읽기 대 쓰기 비율($R / W$)**입니다.

#### 자주 바뀌는 권한에 비트맵이 오히려 손해인 3가지 이유 ($R \lesssim W$)

1. **쓰기 증폭 (Write Amplification)**: 권한 1칸만 바뀌어도 전체 비트 벡터를 재계산·HMAC 재서명·재배포해야 합니다.
2. **RPC 절감 효과 상실**: 1초 만료 비트맵을 1초에 1~2회만 호출되는 API에 쓰면, 어차피 매초 중앙 서버에 1번 왕복하므로 단건 실시간 조회 대비 이득이 없거나 오히려 무겁습니다.
3. **지연 일관성 (Staleness Window)**: TTL이 1초라도 그 1초 사이에는 취소된 권한이 통과할 수 있어 즉시 일관성(Strong Consistency)이 필요한 작업에는 적합하지 않습니다.

#### 권한 성격별 정석 도구 선택표 (`@oa-sdk/auth-gateway` 3계층 역할 분담)

| 권한의 성격 | 읽기/쓰기 패턴 | 비트맵 적합도 | 정석 선택 | 핵심 이유 |
| :--- | :--- | :--- | :--- | :--- |
| **역할 · 플랜 · 조직 기본 권한** | 거의 안 바뀜 · 읽기 압도적 ($R \gg W$) | **최적** | **Cold `baseline` 비트맵** (`./coord-index`) | 한 번 서명해 두면 수 시간 동안 수만 건을 0-RPC O(1) 처리 |
| **전역 역할 정책 · 긴급 기능 차단** | 가끔 바뀜 · 전 사용자 공통 | **부적합** *(사용자별 N장 재발급 낭비)* | **Signed Permission Matrix** (`./matrix`) | 사용자별 비트맵을 건드리지 않고 게이트웨이 메모리의 **공유 테이블 1장**만 교체해 전체 즉시 반영 |
| **자주 바뀌는 개별 공유 · 실시간 상태 · 즉시 일관성** | 자주 바뀜 · 저/중 TPS ($R \lesssim W$) | **손해 (미사용 권장)** | **Pass-2 FSM `DELEGATED` → 실시간 ReBAC/DB 조회** (`./fsm`) | 비트맵으로 구울수록 손해; 해당 리소스만 `DELEGATED`로 승격해 실시간 단건 조회 |
| **초단기 리스 · 핫 킬스위치 (1초~30초)** | **자주 바뀌지만 그 짧은 창 안에 수백~수천 TPS가 몰리는 경우** ($R \gg W$) | **조건부 유리** | **Hot/Ephemeral 티어 + Single-Flight** (`LayeredBitmapManager`) | 1초 동안 1,000건이 몰려도 Single-Flight 1회 갱신 + 나머지 999건 0-RPC로 중앙 DB 폭주 방어 |

> **실전 설계 원칙**: 안 바뀌는 다수(기본 권한)만 Cold 비트맵으로 흡수하고, 전역 변경은 공유 Matrix로, 자주 바뀌거나 즉시 일관성이 필요한 인스턴스 권한은 비트맵에 넣지 말고 Pass-2 `DELEGATED` 실시간 조회로 넘깁니다. Hot/Ephemeral 비트맵은 초고빈도 핫패스($R \gg W$)에서 Cold 캐시를 보호하며 중앙 부하를 흡수할 때만 선택적으로 결합합니다.

---

## 4. 원리 3 — 서명된 Permission Matrix (`./matrix`)

[`matrix.ts`](../../packages/auth-gateway/src/matrix.ts)는 역할·리소스·액션 정책 테이블을 중앙 권한 기관에서 서명해 게이트웨이 메모리에 적재하고, Pass 1(`AOP_ORDER.PASS1_MATRIX = 22`)에서 0-RPC로 판정합니다.

1. **결정론적 Canonical 서명 & ETag**: 모든 엔트리를 `(role, resourceType, action, effect, tenant)` 순으로 정규 정렬한 JSON의 SHA-256을 `etag`로 삼고, `version`·`cacheEpoch`·`updatedAt`·`etag`를 HMAC-SHA256으로 서명합니다.
2. **O(1) 컴파일 인덱스**: 검증에 성공한 문서만 메모리에서 `compileMatrixDenyIndex` / `compileMatrixAllowIndex`(`Set<string>`)로 컴파일합니다.
3. **2가지 집행 모드**:
   - `deny-block`: 명시적 `deny` 규칙을 O(1) 즉시 차단(기본 허용 경로와 결합해 긴급 킬스위치·거부 우선 정책으로 활용).
   - `allowlist`: 명시적 `allow`가 없고 `deny`가 걸린 모든 조합을 차단(화이트리스트 강제).
4. **배포 전 Dry-Run Diff (`previewMatrixDiff`)**: 새 매트릭스를 반영하기 전에 `added`, `removed`, `changed`, `denyAddedCount`, `allowRemovedCount`를 계산해 의도치 않은 권한 회수/확장을 사전 검수합니다.
5. **변조 시 `HTTP 503` Fail-Closed**: 로드된 매트릭스가 없거나 서명 검증 실패·변조가 감지되면 `PermissionMatrixAuthority`는 `403`이 아닌 **`HTTP 503 MATRIX_VERIFICATION_FAILED`**로 Fail-Closed 중단해 운영 경보와 인가 거부를 명확히 구분합니다.

### Coordinate Bitmap vs Signed Matrix 선택 기준

| 기준 | Coordinate Bitmap (`./coord-index`) | Signed Permission Matrix (`./matrix`) |
| :--- | :--- | :--- |
| **주 식별자 축** | 사용자/주체별 컴파일된 비트 벡터 (`subjectId` · `tenantId` · `scopeId`) | 역할·전역 정책 테이블 (`role` · `resourceType` · `action`) |
| **전달 방식** | 요청 헤더/토큰/세션에 실어 전달하거나 엣지 캐시 보관 | 게이트웨이 메모리에 서명 문서로 주기적 동기화 |
| **강점** | 극소 메모리(수십 바이트), 복합 스코프/합타입 Structural-Zero 강제 | 역할 전체에 대한 긴급 Deny 킬스위치, Dry-Run Diff 감사 |
| **함께 쓸 때** | 같은 `AOP_ORDER.PASS1_MATRIX (22)`에서 등록 순서대로 합성 — 주체 비트맵 통과 후 전역 매트릭스 Deny 킬스위치가 즉시 차단 | 둘 다 0-RPC O(1)이므로 결합 비용이 마이크로초 단위 |

---

## 5. 원리 4 — 2-Pass 단방향 3-State 리소스 수명주기 FSM (`./fsm`)

[`fsm.ts`](../../packages/auth-gateway/src/fsm.ts)는 Pass 1(역할/비트맵/매트릭스)을 통과한 요청에 대해 **인스턴스 단위 권한 검사(Pass 2, `AOP_ORDER.PASS2_INSTANCE = 25`)**를 수행하되, 모든 리소스를 외부 ReBAC으로 보내지 않도록 **단방향 3-State 유한 상태 기계(FSM)**로 게이팅합니다.

```mermaid
stateDiagram-v2
  [*] --> UNREGISTERED: 리소스 미등록 (기본 상태)
  UNREGISTERED --> REGISTERED: 정적 규칙 등록 (owner / allowedSubjects / allowedRoles)
  REGISTERED --> DELEGATED: 세밀한 공유/위임 필요 시 외부 ReBAC 위임 승격
  UNREGISTERED --> DELEGATED: 최초 생성부터 ReBAC 위임 등록

  note right of UNREGISTERED
    Pass-2 로컬 통과 (ReBAC RPC = 0회)
    passLayer = pass2_unregistered
  end note

  note right of REGISTERED
    메모리 정적 규칙 O(1) 판정 (ReBAC RPC = 0회)
    passLayer = pass2_registered
  end note

  note right of DELEGATED
    유일하게 외부 ReBAC/OpenFGA 훅 호출
    passLayer = pass2_delegated
  end note
```

### 3대 수명주기 보안 불변식

1. **`INV-01` (`adminResourceBypass = false`)**: 주체가 `admin` 역할을 가졌더라도 `REGISTERED` 규칙이나 `DELEGATED` ReBAC 판정을 자동 우회하지 않습니다. 관리자 접근 역시 명시적 규칙 또는 ReBAC 튜플로 증명되어야 합니다.
2. **`INV-02` (ReBAC 장애 시 `HTTP 503` Fail-Closed)**: `DELEGATED` 상태에서 외부 `evaluateInstance` 훅이 미설정이거나 예외·타임아웃을 발생시키면 절대 허용으로 폴백하지 않고 `HTTP 503 REBAC_UNAVAILABLE`로 즉시 차단합니다.
3. **`INV-03` (단방향 불가역 전이 — 역전이 `409 Conflict`)**: `DELEGATED → REGISTERED` 또는 `REGISTERED → UNREGISTERED` 같은 역전이는 `InvalidLifecycleTransitionError` (`HTTP 409`)로 영구 차단합니다. 한 번 인스턴스 위임이 활성화된 리소스가 임의로 완화된 상태로 되돌아가 권한 우회 레이스를 만드는 것을 원천 방지합니다.

---

## 6. 원리 5 — `#20` 비순환 관측 평면 (`AuthzObservationPlane`)

보안 계층에서 가장 흔한 맹점은 **"인가 엔진이 스스로 자기 상태를 정상이라고 보고하는 순환 관측"**입니다. 예를 들어 코드 회귀로 `UNREGISTERED` 분기 안에서 실수로 ReBAC 클라이언트가 호출되어도, 단순 allow/deny 로그만 보면 모든 요청이 `200 OK`로 정상처럼 보입니다.

[`fsm.ts`](../../packages/auth-gateway/src/fsm.ts)의 `AuthzObservationPlane`은 유계(Bounded) 링 버퍼 위에서 두 가지 비순환 감사를 수행합니다.

1. **Structural-Zero 누수 탐지 (`detectStructuralZeroLeaks`)**:
   - 각 요청의 `passLayer`와 실제 외부 호출 여부 `rebacCalled`를 서로 독립적으로 기록합니다.
   - 0-RPC가 보장되어야 하는 6개 계층(`edge_guard`, `auth`, `pass1_bitmap`, `pass1_matrix`, `pass2_unregistered`, `pass2_registered`) 중 어느 하나에서라도 `rebacCalled === true`가 관측되면 즉시 `healthy: false`와 해당 레코드를 보고합니다.
2. **Cramér's V 직교성 드리프트 분석 (`analyzeOrthogonality`)**:
   - 분할표(Contingency Table)의 카이제곱 통계량 $\chi^2$로부터 정규화 연관 계수 Cramér's V를 계산합니다.

$$
V = \sqrt{\frac{\chi^2}{n \cdot \min(r - 1,\; c - 1)}} \in [0, 1]
$$

   - **정상 직교 기대 축** (예: `surface × outcome`): 동일한 주체·정책이라면 접근 경로(서피스)가 다르다고 인가 결과가 치우쳐서는 안 됩니다($V < 0.3$). 특정 서피스에서만 거부가 몰리면 설정 드리프트 징후입니다.
   - **정상 상관 기대 축** (예: `primaryRole × outcome`): 역할에 따라 허용/거부가 분명히 갈려야 합니다($V \ge 0.3$). 이 값이 0에 수렴하면 권한 경계가 무력화되었을 가능성을 시사합니다.

---

## 7. 원리 6 — Edge 보안 가드 (`./edge-guard`) & `oa1.*` 능력 토큰 (`./auth`)

### 7.1 Edge 보안 가드 프리플라이트 (`AOP_ORDER.EDGE_GUARD = 15`)

[`edge-guard.ts`](../../packages/auth-gateway/src/edge-guard.ts)는 인증 엔진이나 비즈니스 라우터가 깨어나기 전 엣지 경계에서 다음 6단계를 순차 실행합니다.

1. **경로 정규화**: `//api//oauth/register` 같은 이중 슬래시 우회 시도를 단일 슬래시(`/api/oauth/register`)로 접어 경로 매칭 불일치를 차단합니다.
2. **스캐너 & 공개 DCR 차단 (`403`)**: `/.env`, `/.git`, `.php`/`.bak` 탐침 및 공개 `/api/oauth/register` 등록 시도를 즉시 차단합니다.
3. **HTTP 메서드 · URL 화이트리스트 (`403`)**: 허용 목록 밖 메서드(`TRACE`, `PROPFIND` 등)와 명시 차단 경로를 거부합니다.
4. **MCP `Origin` DNS-Rebinding 방어 (`403`)**: `/mcp` 경로 요청에 `Origin` 헤더가 존재할 때 허용 Origin 목록과 불일치하면 브라우저 경유 로컬 MCP 탈취(DNS Rebinding)로 간주해 차단합니다.
5. **RFC 9728 Protected Resource Metadata (`200`)**: `/.well-known/oauth-protected-resource*` 요청은 인증 없이 표준 OAuth 메타데이터 JSON을 직접 반환합니다.
6. **프리플라이트 Bearer 챌린지 (`401`)**: 보호 접두사에 `Authorization: Bearer`가 없으면 `WWW-Authenticate: Bearer resource_metadata="..."` 챌린지를 즉시 반환합니다.

### 7.2 `oa1.*` HMAC-SHA256 능력 토큰: RFC 4648 §3.5 비가변성 & 단조 축소

[`core.ts`](../../packages/auth-gateway/src/core.ts)와 Rust 구현([`crates/spec-vault-rs/src/auth.rs`](../../crates/spec-vault-rs/src/auth.rs))은 동일한 와이어 포맷 `oa1.<b64url(claims)>.<b64url(hmac-sha256)>`을 공유합니다.

- **RFC 4648 §3.5 정규 Base64URL 비가변성(Non-Malleability)**: Base64URL 문자열의 마지막 문자가 2-bit 또는 4-bit의 미사용 패딩 비트를 남길 때, 그 비트가 `0`이 아닌 비정규 인코딩을 허용하면 동일한 페이로드/서명에 대해 여러 문자열 표현이 통과하는 서명 변형 문제가 발생합니다. TS와 Rust 양쪽 디코더 모두 잔여 비트가 0이 아니면 즉시 거부합니다.
- **단조 축소(Monotonic Attenuation, `AOP_ORDER.ATTENUATION = 50`)**: 게이트웨이가 하위 MCP·CLI·프록시 홉으로 요청을 위임할 때 부모 주체의 권한을 그대로 넘기지 않고, 더 좁은 `surfaces`, `scopes`, `tenants`, `ttlSec`만 담은 자식 `oa1.*` 토큰을 발급합니다. 부모가 보유하지 않은 권한을 요청하면 `ESCALATION_DENIED`로 Fail-Closed 차단하며, `delegationChain`에 위임 계보를 누적 기록합니다.

---

## 8. 패키지 경계와 하위 호환 격리 구조 (`compat/auth-gateway`)

보안·AOP·게이트웨이 엔진의 소유권과 구 `@oa-sdk/authoring-kit` 호환 경로는 **물리적 디렉터리 단위**로 엄격히 분리되어 있습니다.

```mermaid
flowchart TB
  subgraph CANON["정본 독립 패키지 (@oa-sdk/auth-gateway · 0 authoring-kit 의존)"]
    AG["./aop · ./coord-index · ./matrix · ./fsm<br/>./edge-guard · ./auth · ./gateway · ./edge · ./node"]
  end

  subgraph AK["@oa-sdk/authoring-kit (워크스페이스·컴파일러·Vault 전용)"]
    AK_INT["내부 모듈: vault/ · transports · tsp · cli/<br/>auth/filesystem.ts · auth/cli.ts"]
    COMPAT["격리 하위 호환 계층 (삭제 예정)<br/>src/compat/auth-gateway/{aop,edge,full}.ts<br/>태그: [COMPAT:AUTH-GATEWAY]"]
  end

  subgraph L2["L2 오케스트레이션 (spec-ops-agent-evals)"]
    L2AUTH["src/auth.ts"]
  end

  AK_INT -->|직접 임포트 (호환 심 0건 의존)| AG
  L2AUTH -->|직접 임포트| AG
  L2AUTH -->|워크스페이스 FS/CLI만 임포트| AK_INT
  COMPAT -. "@deprecated named re-export" .-> AG
```

- **격리 불변식**: `@oa-sdk/authoring-kit`의 모든 내부 모듈과 `examples/authoring-oa-sdk/*`는 `src/compat/auth-gateway/`를 전혀 임포트하지 않으며, [`compat-auth-gateway.test.ts`](../../packages/authoring-kit/test/compat-auth-gateway.test.ts)가 매 CI 실행마다 내부 코드의 호환 계층 역의존 0건을 자동 검증합니다.
- **일괄 제거 준비**: 향후 하위 호환 지원 종료 시 [`packages/authoring-kit/src/compat/auth-gateway/README.md`](../../packages/authoring-kit/src/compat/auth-gateway/README.md)의 5단계 절차에 따라 `src/compat/auth-gateway/` 디렉터리와 `[COMPAT:AUTH-GATEWAY]` 마커가 붙은 몇 줄만 제거하면 핵심 코드 수정 없이 깔끔하게 분리됩니다.
