# Official `@typespec/*` → `oa-gen` → Protocol-Swappable Client & Spec-Ops Pipeline

이 예제는 **`bun-graph-db` 문서·노트 작성 도구 API(`/api/author/*`)** 를 공식 TypeSpec(`@typespec/http`, `@typespec/openapi3`) 계약으로 정의하고, `oa-sdk` 파이프라인을 수직 관통해 생성한 단일 Typed Client와 **`ttsc-doc` + `oa-sdk` + `@spec-platform/md-meta-core`** 통합 스펙 운영 체계를 함께 제공합니다.

## 1. API 계약 & 코드젠 드라이버

- [typespec/tspconfig.yaml](./typespec/tspconfig.yaml) — OpenAPI 3.2.0 출력 설정
- [typespec/main.tsp](./typespec/main.tsp) — `/api/author/*` 공식 TypeSpec 계약 (`getAuthoringCatalog`, `getAuthoringItem`, `saveAuthoringItem`, `allocateAuthoringKey`, `verifyAuthoringKey`)
- [pipeline.ts](./pipeline.ts) — `tsp compile` → `@oa-sdk/parser` 3.2 검증 → `@oa-sdk/codegen` (`types.ts`) · `@oa-sdk/client` (`client.ts`) · `@oa-sdk/router` (`router.ts`) 생성 드라이버
- [scenarios.ts](./scenarios.ts) — 선언적 시나리오 팩 (`happy-path`, `validation-422-recovery`, `fault-503-failover`)
- [Authoring OA-SDK 통합 테스트](../../test/integration/authoring-oa-sdk-pipeline.test.ts) — 단일 `createClient` 인스턴스로 `mock-in-memory`, `bun-graph-db-in-process`, `mock-node-http` 3개 타깃 동일 시나리오 실행 (`runScenarioMatrix`)

## 2. Spec-Ops (`ttsc-doc` + `oa-sdk` + `md-meta-core`) 인터페이스 관리 & 스펙 운영 파이프라인

- [spec-ops/config/interface-spec.marker-profile.json](./spec-ops/config/interface-spec.marker-profile.json) — `shared-marker-profile/v1` 닫힌 마커 프로필 (`doc`/`both`/`code` 3표면 + `protocolConstraint`/`interfaceRationale`)
- [spec-ops/schemas/interface-spec.recipe.json](./spec-ops/schemas/interface-spec.recipe.json) — 마커 프로필에서 무드리프트 컴파일된 `md-meta-schema-recipe/v1` + [registry.json](./spec-ops/schemas/registry.json)
- [spec-ops/config/profile.json](./spec-ops/config/profile.json) — Layer 1.5 `검증 시나리오` → `scenarios` 헤딩 수집과 2-Layer JSON IR / XLSX 투영을 선언한 `md-meta-domain-profile/v1`
- [spec-ops/src/interface-registry.ts](./spec-ops/src/interface-registry.ts) — `InterfaceCatalogRegistry` + 런타임 핫스왑·503 폴백·SLA 계측을 수행하는 `ProtocolTransportRegistry`
- [spec-ops/src/authoring-service-bridge.ts](./spec-ops/src/authoring-service-bridge.ts) — 생성 클라이언트 + `ProtocolTransportRegistry` + `bun-graph-db/feedback` 에러 정규화를 결합한 `AuthoringInterfaceBridge`
- [**`@oa-sdk/authoring-kit`**](../../packages/authoring-kit/README.md) ([표준 가이드](../../docs/guides/authoring-kit-standard.md) · [Spec Vault 가이드](../../docs/guides/spec-vault-vcs.md) · [Rust Data-Plane](../../crates/spec-vault-rs/README.md) · [구현 관리 원장](../../docs/internal/authoring-kit-implementation-ledger.md)) — 정식 승격된 표준 라이브러리 (`guide` · `hash-spec-v1` · `pins` · `transports` · `prompt-pack` · `blueprint` · `routing` · `tsp` · `compiler` · `scanner` · `vault` · `vault-edge` 12종 서브패스 + `oa-authoring` CLI)
- [character-bible/README.md](./character-bible/README.md) — TypeSpec(`.tsp`) SSOT 우선 4단계 온보딩으로 구축한 캐릭터·관계 설정 신규 도메인 (`char-profile`, `char-relation` + Zero-Eval 가드)
- [agent-catalog/README.md](./agent-catalog/README.md) — Mastra + ACP v2 + MCP 전문 에이전트 카탈로그 단일 `.tsp` SSOT 도메인 (`skill-spec`, `workflow-contract`, `agent-profile`, `service-exposure` + `agent-delegate` 블루프린트)
- [spec-ops/src/model-routing.ts](./spec-ops/src/model-routing.ts) — `@oa-sdk/authoring-kit/routing` 재노출 심(3티어 `gpt-6-luna` → `gpt-6.1-terra` → `gpt-6.2-sol` 라우팅 및 복구 변환기)
- [spec-ops/config/authoring-guide.json](./spec-ops/config/authoring-guide.json) — `md-meta-authoring-guide/v1` 선언형 Spec-Ops 작성 가이드 ([DOCUMENTATION-GUIDE.md](./spec-ops/docs/DOCUMENTATION-GUIDE.md) 자동 동기화)
- [spec-ops/authoring-bench.ts](./spec-ops/authoring-bench.ts) — OpenAI 격리 에이전트 문서 작성 벤치마크 & `--routing tiered` 3티어 에스컬레이션 하네스
- [spec-ops/docs/README.md](./spec-ops/docs/README.md) — 4계층 관리 문서 허브 (`design` · `specs` · `engineering` · `reference` · 자동 동기화 `DOCUMENTATION-GUIDE.md`)
- [spec-ops/ops-pipeline.ts](./spec-ops/ops-pipeline.ts) — 5단계 통합 오퍼레이션 드라이버
- [LIFECYCLE-ARCHITECTURE.md](./LIFECYCLE-ARCHITECTURE.md) — `oa-sdk` 고도화 라이프사이클 · `evidence-flow` 관계 그래프 · `spec-management-platform` 미싱링크 검증 기초 규격
- [PROCEDURE-BLUEPRINT-SPEC.md](./PROCEDURE-BLUEPRINT-SPEC.md) — `md-meta-procedure-blueprint/v1` 슬롯 필링 절차 엔진 및 4대 트랜스포트 · `hash-spec/v1` 규격
- [evidence-flow-graph/README.md](./evidence-flow-graph/README.md) — Evidence Flow 관계 그래프 `md-meta` 워크스페이스 (4종 레시피, 2계층 미싱링크 훅, 선언형 가이드 [authoring-guide.json](./evidence-flow-graph/config/authoring-guide.json))
- [spec-ops-agent-evals/ORCHESTRATION.md](./spec-ops-agent-evals/ORCHESTRATION.md) — 오케스트레이션 문서 허브 (공식 정본: [아키텍처](../../docs/guides/orchestration-architecture.md) · [서버 운영](../../docs/guides/orchestration-server-operations.md) · [에이전트 운영](../../docs/guides/orchestration-agent-operations.md) · [평가 기준선](../../docs/guides/orchestration-eval-benchmarks.md))
- [Spec-Ops 통합 테스트](../../test/integration/spec-ops-pipeline.test.ts) — 5단계 파이프라인 E2E 검증

## 3. 실행 방법

```bash
# 3-프로토콜 Authoring Matrix 검증
npx vitest run test/integration/authoring-oa-sdk-pipeline.test.ts

# Spec-Ops 5단계 파이프라인 CLI 실행 & 통합 테스트
node --import tsx examples/authoring-oa-sdk/spec-ops/ops-pipeline.ts
npx vitest run test/integration/spec-ops-pipeline.test.ts

# ttsc-doc 3계층 SSOT 동기화 검증
ttsc-doc sync --check --cwd examples/authoring-oa-sdk/spec-ops
ttsc-doc doc audit --strict --cwd examples/authoring-oa-sdk/spec-ops
```
