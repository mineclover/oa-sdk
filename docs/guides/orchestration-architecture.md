# 오케스트레이션 시스템 아키텍처 & 의존성 경계

글쓰기·스펙 작성 오케스트레이션 체계의 **3계층 구조, 패키지·런타임 의존성 경계, L1/L2 결합도 분리 규약**을 정의하는 아키텍처 정본입니다.

- **연관 역할별 운영 가이드 (SSOT)**:
  - 서버 기동 · 포트 · HTTP/SSE · Vault 운영: [오케스트레이션 서버 운영 가이드](./orchestration-server-operations.md)
  - 에이전트 실행 · 라우팅 · HITL · DAG · CI 운영: [오케스트레이션 에이전트 운영 가이드](./orchestration-agent-operations.md)
  - 프레임워크 비교 평가 · 8종 케이스 기준선: [오케스트레이션 평가 하네스 & 벤치마크](./orchestration-eval-benchmarks.md)
  - Mastra + ACP v2 + MCP + `md-meta` 확장 설계: [Mastra + ACP v2 + MCP + `md-meta` 개념 정본](./orchestration-mastra-acp-md-meta.md)
  - 횡단 관심사 AOP · 멀티서피스 인증 & 조합형 게이트웨이: [설계 원리 정본](../concepts/auth-gateway-principles.md) · [AOP 인증 & 조합형 게이트웨이 가이드](./orchestration-auth-and-gateway.md)
- **하위 라이브러리 & 프로토콜 정본**:
  - [Authoring Kit 표준 가이드](./authoring-kit-standard.md) · [Library Entrypoints](./library-entrypoints.md) · [API Index](../internal/api-index.md#authoring-kit-oa-sdkauthoring-kit)
  - [TypeSpec Authoring Compiler](./typespec-authoring-compiler.md) · [Spec Vault & Workspace Scanner](./spec-vault-vcs.md) · [Rust Data-Plane (`spec-vault-rs`)](../../crates/spec-vault-rs/README.md)
  - [PROCEDURE-BLUEPRINT-SPEC.md](../../examples/authoring-oa-sdk/PROCEDURE-BLUEPRINT-SPEC.md) · [LIFECYCLE-ARCHITECTURE.md](../../examples/authoring-oa-sdk/LIFECYCLE-ARCHITECTURE.md)

---

## 1. 전체 3계층 시스템 구조

```mermaid
flowchart TB
    subgraph L1AG["L1-A. 독립 AOP · 보안 · 게이트웨이 (@oa-sdk/auth-gateway · 10 서브패스 · 0 authoring-kit 의존)"]
        L1AG1["AOP 커널 · Edge 보안 가드<br/>./aop (10→12→15→20→22→25→30→40→50→60→70→100) · ./edge-guard"]
        L1AG2["qa-sdk Pass-1/Pass-2 권한 엔진 & #20 관측<br/>./coord-index · ./matrix · ./fsm"]
        L1AG3["범용 멀티서피스 인증 & 조합형 게이트웨이<br/>./auth · ./gateway · ./edge (8 순수 Web) · ./node"]
    end

    subgraph L1["L1-B. 정식 표준 코어 (@oa-sdk/authoring-kit · 15 서브패스 + oa-authoring CLI)"]
        L1A["계약 · 가이드 · 프롬프트<br/>./tsp · ./compiler · ./guide · ./prompt-pack"]
        L1B["오케스트레이션 계약 · 라우팅 · 트랜스포트<br/>./blueprint · ./routing · ./transports"]
        L1C["무결성 · 스캔 · 버전 관리<br/>./hash-spec-v1 · ./pins · ./scanner · ./vault · ./vault-edge"]
        L1D["호환 re-export & 워크스페이스 FS/CLI 어댑터<br/>./aop · ./auth · ./auth-edge (→ @oa-sdk/auth-gateway 위임)"]
        L1RS["Rust Data-Plane (선택 · 비트/토큰 일치)<br/>crates/spec-vault-rs (spec-vault CLI/HTTP/MCP · auth.rs)"]
    end

    subgraph L2["L2. 오케스트레이션 · Studio · Eval (examples/authoring-oa-sdk/spec-ops-agent-evals/)"]
        subgraph L2P["프로덕션 경로 (Zero @langchain/* · /v1/responses · Async Only)"]
            GW["auth.ts · unified-gateway-server.ts<br/>단일 Fail-Closed AOP 멀티서피스 게이트웨이 (gateway:serve)"]
            WR["workspace-registry.ts · studio-ui.ts<br/>동적 도메인 레지스트리 · UI 뷰 분리"]
            CAT["agent-catalog-loader.ts · mastra-mcp-gateway.ts<br/>md-meta 동적 로더 · AgentController · MCP 2026-07-28"]
            ACP["acp-v2-adapter/* · acp-client-bridge.ts<br/>ACP v2 STDIO 서버 · @mastra/acp 외부 위임 브리지"]
            DAG["procedure-dag-compiler.ts<br/>Mastra .then/.parallel/.branch + HITL + SpecVault"]
            SW["studio-workflows.ts · slot-filler-workflow.ts · recipe-studio.ts<br/>authorDocument / createRecipe / SlotFilling (.dountil)"]
            ST["studio-storage.ts<br/>Two-Store Locking (LibSQLStore + node:sqlite)"]
            RUN["aisdk-runner.ts / mastra-runner.ts · authoring-eval-core.ts<br/>Vercel AI SDK v7 + Mastra (ModelMessage)"]
            SRV["studio-server.ts<br/>UIMessageStream SSE · /api/studio/* · Pins · SSE Proxy · Restart HITL"]
        end
        subgraph L2E["프레임워크 비교 Eval 하네스 (격리 계층)"]
            EV["cli.ts · orchestration.ts · shared-llm.ts<br/>direct / langchain / langgraph / omp · Langfuse"]
        end
    end

    subgraph L3["L3. 도메인 워크스페이스 & 외부 엔진 · 클라우드"]
        DOM["도메인 워크스페이스<br/>spec-ops · evidence-flow-graph · character-bible · agent-catalog · custom"]
        EXT["외부 계약/실행 엔진<br/>spec-management-platform · ttsc-doc · novel-engine-ts · google-tools · bun-graph-db"]
        CLOUD["외부 서비스<br/>OpenAI /v1/responses · Langfuse Cloud · Spec Vault HTTP / Cloudflare DO+R2"]
    end

    L1AG1 & L1AG2 & L1AG3 --> L1D
    L1AG1 & L1AG2 & L1AG3 --> L2P
    L1A & L1B & L1C & L1D --> L2P
    L1B --> L2E
    L1C & L1D <-->|spec-vault-sync/v1 · oa1.* HMAC-SHA256 일치| L1RS
    L1A --> DOM
    L2P --> DOM
    L2P & L2E --> EXT
    L2P & L2E --> CLOUD
    L1C --> CLOUD
```

---

## 2. 패키지 · 런타임 의존성 매트릭스

핵심 원칙은 **L1 표준 코어 ↔ L2 프로덕션 오케스트레이션 ↔ L2 비교 Eval 하네스 ↔ L3 도메인 워크스페이스** 간의 단방향·최소 의존성 경계 유지입니다.

| 레이어 / 패키지 | 선언 파일 | 런타임 의존성 | 금지 / 격리 경계 |
| :--- | :--- | :--- | :--- |
| **`@oa-sdk/auth-gateway`** (L1-A 독립 보안·AOP·게이트웨이) | [package.json](../../packages/auth-gateway/package.json) | **`zod` (`^4.6.7`)** 단독 (`./aop`·`./coord-index`·`./matrix`·`./fsm`·`./edge-guard`는 외부 런타임 의존성 0개) | `@oa-sdk/authoring-kit`, `@oa-sdk/codegen`, LLM 프레임워크에 **완전 비의존**. 8개 순수 Web Standard 서브패스는 `node:*`·`Buffer` 0건 |
| **`@oa-sdk/authoring-kit`** (L1-B TS 코어) | [package.json](../../packages/authoring-kit/package.json) | **`@oa-sdk/auth-gateway` (`workspace:*`)**, **`@oa-sdk/codegen` (`workspace:*`)**, **`zod` (`^4.6.7`)** 3개 + Node 26 내장 `node:sqlite` | `@mastra/core`, `ai`, `@langchain/*`, OpenAI SDK에 **완전 비의존**. `./aop` · `./auth-edge` · `./vault-edge`는 `node:*`·`Buffer`마저 0개(자체 인라인 번들) |
| **`spec-vault-rs`** (L1 Rust Data-Plane, 선택) | [Cargo.toml](../../crates/spec-vault-rs/Cargo.toml) | `axum`, `blake3`, `rusqlite`(bundled), `zstd`, `rayon`, `tokio`, `reqwest`(`rustls-tls`) | Stage-1 `.tsp` 프론트엔드(TS `@typespec/compiler`)를 복제하지 않고 `authoring-tsp-ir/v1` · `.spec-vault/` · `spec-vault-sync/v1`만 비트 일치 공유 |
| **`spec-ops-agent-evals` 프로덕션 경로** (L2) | [package.json](../../examples/authoring-oa-sdk/spec-ops-agent-evals/package.json) | `@mastra/core@^1.89.0`, **`@mastra/acp@^0.4.5`**, **`@mastra/libsql@^1.34.0`**, `ai@^7.1.4`, `@ai-sdk/openai@^4.0.133`, `@langfuse/{client,otel,tracing}@^6.2.0`, `@opentelemetry/*`, `zod@^4.6.7`, Node 26 내장 `node:sqlite` | **Zero `@langchain/*` 임포트**, **Zero `../../spec-ops/src/model-routing` 우회 임포트**, 레거시 `provider.chat(` · 동기 `execFileSync` · deprecated `startSSE` 호출 금지, **`@libsql/client` 직접 임포트 금지**, 실시간 상태의 `md-meta` 역기록 금지 (`studio-pipeline.test.ts` 및 E2E 테스트에서 회귀 차단) |
| **`spec-ops-agent-evals` Eval 비교 경로** (L2) | [shared-llm.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/shared-llm.ts) | `@langchain/{core,langgraph,openai}`, `@langfuse/langchain` (프로덕션 경로와 모듈 분리) | LangChain/LangGraph/Direct/`omp` 비교 실행 전용. 프로덕션 `studio-server`·`mastra-runner`·`aisdk-runner`에서 임포트 금지 |
| **외부 CLI / MCP / 검증 엔진** (L3) | 환경변수 오버라이드 가능 | `spec-platform` CLI, `ttsc-doc`, `novel-engine-ts`(CLI 3종·MCP 3종), `google-tools`(`md-workbench`, `pin.json` `65840c0` 84/84) | **Zero Root Pollution**: `novel-engine-ts/`·`google-tools/` 루트 직접 쓰기 차단(임시 디렉터리 또는 `artifacts/runs/<runId>/`만 허용) |

> **독립 패키지 주의**: `examples/authoring-oa-sdk/spec-ops-agent-evals`는 루트 `pnpm-workspace.yaml` 밖의 독립 패키지이므로, `@oa-sdk/authoring-kit`를 빌드한 뒤 해당 디렉터리에서 별도로 `pnpm install`을 실행합니다.

---

## 3. 결합도 분리 설계 규약 (모듈 책임 경계)

1. **L2 → L1 직결 심 단일화 (L3 역참조 제거)**:
   - `spec-ops-agent-evals/src/`의 모든 L1 코어 소비는 로컬 얇은 심([model-routing.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/model-routing.ts), [procedure-blueprint.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/procedure-blueprint.ts), [prompt-pack.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/prompt-pack.ts), [transport-executors.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/transport-executors.ts), [hash-spec-v1.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/hash-spec-v1.ts), [contract-pin-verifier.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/contract-pin-verifier.ts))을 통해 L1(`@oa-sdk/authoring-kit`)로 직결되며, L3 `spec-ops` 도메인 모듈을 우회하지 않습니다.
2. **프레임워크 중립 메시지 코어 ([authoring-eval-core.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/authoring-eval-core.ts))**:
   - Zod 출력 스키마, `ModelMessage` 기반 프롬프트 빌더, 덕타이핑 호환 어댑터(`toAiSdkMessages`), 케이스 필터, 라우팅 계획, 리포트 집계를 `@langchain/*` 없는 독립 코어로 분리했습니다.
   - [shared-llm.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/shared-llm.ts)는 Eval 비교기 전용 LangChain 어댑터 역할만 맡습니다.
3. **도메인 워크스페이스 레지스트리 ([workspace-registry.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/workspace-registry.ts))**:
   - `StudioWorkspaceDescriptor`(`id`, `label`, `dir`, `gradingStrategy`, `defaultContextFiles`, `defaultTargetPaths`) 기반으로 `spec-ops` · `evidence-flow-graph` · `character-bible` · `agent-catalog` 및 사용자 정의 `workspaceDirs`를 단일 레지스트리에서 조회합니다.
   - `studio-server.ts` / `studio-workflows.ts` / `slot-filler-workflow.ts` / `procedure-dag-compiler.ts`가 동일한 레지스트리를 공유하므로 새 도메인을 붙일 때 서버 분기 코드를 수정하지 않습니다.
4. **Studio UI 뷰 분리 ([studio-ui.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-ui.ts))**:
   - HTML/CSS/클라이언트 스크립트 렌더링을 HTTP 라우터([studio-server.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-server.ts))에서 분리하고, 워크스페이스 목록을 `GET /api/studio/workspaces`로 동적 로드합니다.
5. **환경변수 기반 외부 경로 분리**:
   - [pins.ts](../../packages/authoring-kit/src/pins.ts), [transports.ts](../../packages/authoring-kit/src/transports.ts), [recipe-studio.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/recipe-studio.ts), [env-loader.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/env-loader.ts)의 외부 저장소/CLI 경로는 모두 환경변수(`NOVEL_ENGINE_ROOT`, `GOOGLE_TOOLS_ROOT`, `GOOGLE_TOOLS_PIN_PATH`, `SPEC_MANAGEMENT_PLATFORM_ROOT`, `SPEC_PLATFORM_CLI_PATH`, `MD_META_CORE_ENTRY`, `LANGFUSE_ENV_CANDIDATES`)로 오버라이드할 수 있습니다.
6. **동적 에이전트 카탈로그 · MCP 2026-07-28 게이트웨이 분리 ([agent-catalog-loader.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/agent-catalog-loader.ts) · [mastra-mcp-gateway.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-mcp-gateway.ts))**:
   - `loadAgentCatalog()`가 비동기 `execFileAsync` (`spec-platform meta query --json`)로 `agent-catalog/docs/*.md`의 `skill-spec` · `workflow-contract` · `agent-profile` · `service-exposure`를 읽기 전용 로드하고, `CatalogAgentRuntime`이 Mastra `Agent` + `Workspace<LocalFilesystem>` + `AgentController<CatalogControllerState>`를 정책 격리 상태로 바인딩합니다.
   - `AgentBindingRegistry` 및 `MastraAgentCatalogMcpServer`(`MCPServerBase`, `mcpVersion: 2`, `protocolVersion: '2026-07-28'`)가 `list_agents` · `get_agent` · `call_agent` · 추천 워크플로 도구(`run_architecture_review`)를 Streamable HTTP / STDIO로 노출합니다(`startSSE` 미사용).
7. **ACP v2 서버 어댑터 & 외부 ACP 위임 브리지 격리 ([acp-v2-adapter/index.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-v2-adapter/index.ts) · [acp-client-bridge.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-client-bridge.ts))**:
   - `src/acp-v2-adapter/`(`protocol-handler.ts`, `session-mapper.ts`, `event-mapper.ts`, `entity-replay-manager.ts`, `permission-bridge.ts`, `cli.ts`)가 `@mastra/core/agent-controller` · `@mastra/core/signals` 위에서 JSON-RPC 2.0 STDIO 서버와 4대 의미 불변식을 격리 구현합니다.
   - `acp-client-bridge.ts`는 `@mastra/acp@^0.4.5`(`AcpAgent`, `createACPTool`)를 `AgentDelegationBridge`(`protocol: 'acp-v2'`) 및 `createCompositeAgentDelegationBridge`로 감싸며, `ProcedureDagRuntime`이 `read-only` `LocalFilesystem` 격리·요청 권한 차단(`onPermissionRequest`)·결정적 스키마 검증(`review-result.schema.json`)을 강제하도록 연결합니다.
8. **이중 저장소 잠금 규칙(Two-Store Locking) 기반 영속 스토리지 ([studio-storage.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-storage.ts))**:
   - `storagePath`가 지정되면 Mastra `MastraCompositeStore`(`workflows`, `memory`)는 `@mastra/libsql@^1.34.0` `LibSQLStore`(`file:<absPath>`)가 단독 점유하고, Studio 실행 인덱스(`studio_runs` 테이블)는 Node 내장 `node:sqlite` `DatabaseSync`가 전용 동반 파일 `<absPath>.studio.db`(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;`)로 분리 관리하여 동일 `.db` 파일 동시 오픈으로 인한 `SQLITE_BUSY`를 원천 차단합니다(`@libsql/client` 직접 임포트 없음). `storagePath` 미지정 또는 `':memory:'`일 때는 `InMemoryStore` + 메모리 `Map`을 사용합니다.
9. **워크플로 · DAG · 슬롯 필러 모듈 분할 경계 (S8 퍼사드/내부 모듈 분리)**:
   - 외부 호출자와 테스트는 기존 3대 진입점의 공개 Export 시그니처 100%를 그대로 유지하면서, 내부 책임을 순환 없는(acyclic) 모듈로 분리합니다.
   - **DAG 컴파일러 & 런타임 ([procedure-dag-compiler.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/procedure-dag-compiler.ts))**: 스키마/계약([dag-schemas.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/dag-schemas.ts)) → 단계/트랜스포트 실행기([dag-stage-executors.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/dag-stage-executors.ts)) → 위상 컴파일러 및 영속 재개 런타임([dag-runtime.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/dag-runtime.ts)).
   - **Studio 워크플로 런타임 ([studio-workflows.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-workflows.ts))**: 공용 타입/컨텍스트/스키마([studio-workflow-types.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-workflow-types.ts)) → 문서 작성 워크플로([author-workflow.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/author-workflow.ts)) → 레시피 작성/감사 워크플로([recipe-workflow.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/recipe-workflow.ts)).
   - **단일 단계 슬롯 필러 ([slot-filler-workflow.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/slot-filler-workflow.ts))**: 비파괴 패치/격리 스테이징([slot-fill-apply.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/slot-fill-apply.ts)) · 프롬프트 컴파일/AI SDK v7 호출([slot-fill-prompt.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/slot-fill-prompt.ts)) · 상태/이벤트 스키마([slot-fill-schemas.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/slot-fill-schemas.ts)).

10. **독립 AOP · 매트릭스/좌표 비트맵 · 2-Pass FSM · Edge Guard 경계 ([`@oa-sdk/auth-gateway`](../../packages/auth-gateway/README.md) · [unified-gateway-server.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/unified-gateway-server.ts))**:
    - 보안 헤더(`10`), 외곽 `#20` 비순환 관측(`12`), Edge 보안 가드(`15`), 인증·인가(`20`), Pass-1 O(1) `qa-sdk` 좌표 비트맵 & 서명 Permission Matrix(`22`), Pass-2 단방향 3-State 리소스 수명주기 FSM & ReBAC 훅(`25`), 레이트 리미트(`30`), 헤더/환경변수 정규화(`40`), 단조 권한 축소(`50`), 인가 후 감사(`60`), 타임아웃(`70`)을 도메인 타깃과 완전히 분리된 독립 패키지 `@oa-sdk/auth-gateway`에서 관리합니다.
    - `@oa-sdk/authoring-kit`의 모든 내부 모듈과 L2 예제는 `@oa-sdk/auth-gateway`를 직접 임포트하며, 구 `./aop` · `./auth-edge` · `./auth` 하위 호환 re-export는 [`packages/authoring-kit/src/compat/auth-gateway/`](../../packages/authoring-kit/src/compat/auth-gateway/README.md) 단일 디렉터리에 격리해 언제든 일괄 제거할 수 있습니다([설계 원리 정본](../concepts/auth-gateway-principles.md) · [AOP 인증 & 게이트웨이 가이드](./orchestration-auth-and-gateway.md)).

---

## 4. L1 `@oa-sdk/authoring-kit` 15대 서브패스 역할 지도

상세 Export 목록과 CLI 플래그는 [Library Entrypoints](./library-entrypoints.md)와 [Authoring Kit 표준 가이드](./authoring-kit-standard.md)를 SSOT로 참조합니다.

| 관심사 축 | 서브패스 | 오케스트레이션에서의 책임 |
| :--- | :--- | :--- |
| **오케스트레이션 계약 · 실행 부품** | `./blueprint`, `./transports`, `./routing`, `./prompt-pack` | Kahn 위상 정렬 DAG 청사진 · `CONF_` 충돌 가드 · 4대 실행 트랜스포트(MCP HTTP 포함) · GPT-6 3티어 사다리 · 상속형 프롬프트 팩 |
| **SSOT 스펙 · 작성 표준** | `./tsp`, `./compiler`, `./guide` | 단일 `.tsp` + `// @md.*` Pragma 4단계 컴파일 · 선언형 작성 가이드 비파괴 동기화/드리프트 검사 |
| **무결성 · 스캔 · 버전 관리** | `./hash-spec-v1`, `./pins`, `./scanner`, `./vault`, `./vault-edge` | RapidHash V3(`rh3:`) + BLAKE3(`b3:`) 봉인 · 업스트림 핀 검증 · 독립 워크스페이스 스캐너 · Local-First/원격 CAS Vault |
| **횡단 관심사 (AOP · 인증 · 게이트웨이)** | `./aop`, `./auth-edge`, `./auth` | 순수 Web Standard AOP 합성 커널(`JoinPoint`/`Pointcut`/`Advice`/`Weaver`) · `oa1.*` HMAC-SHA256 능력 토큰 · 단조 축소 · 인증 FS/MCP/CLI 어댑터 · 조합형 게이트웨이 |
