# 패키지 구조

제품 범위와 신규 작업 승인 기준은 [`../platform-scope.md`](../platform-scope.md)가 소유한다.
이 문서는 현재 물리 package 구조와 dependency boundary를 설명한다.

```
oa-sdk/
  packages/
    openapi-projection-contract/ @oa-sdk/openapi-projection-contract OAS projection contract + validation [core]
    core/          @oa-sdk/core         공유 유틸 (pascalCase, toColonPath, collectTypeNames) [core]
    parser/        @oa-sdk/parser       OAS 3.2 파서 + IR + fold + lint + query [core]
    schemas/       @oa-sdk/schemas      TypeSpec production source (`main.tsp`, `version.tsp`, domain modules) + Definition Builder rollback + OAS artifact 검증 [core]
    typespec-decorators/ @oa-sdk/typespec-decorators versioned TypeSpec extension helper [core]
    codegen/       @oa-sdk/codegen      Zod/Drizzle → OAS + typegen + CLI [core]
    spec-lens/     @oa-sdk/spec-lens    OpenAPI spec change history + observation [core]
    spec-lens-contract/ @oa-sdk/spec-lens-contract browser-safe spec-lens HTTP contract [core]
    ast-sync/      @oa-sdk/ast-sync     V3 Unified AST bidirectional sync + taxonomy + type guards [core]
    tools/         @oa-sdk/tools        Universal Tool Engine for MCP, CLI, and Schema Bridge [core]
    rpc/           @oa-sdk/rpc          TypeSpec/Surface IR procedure runtime (JSON-RPC/REST) [downstream]
    popup-bridge/  @oa-sdk/popup-bridge Origin-verified popup MessageChannel runtime [downstream]
    mock-server/   @oa-sdk/mock-server  AJV Mock 서버 (MSW + Node HTTP) + 테스트 헬퍼 [downstream]
    router/        @oa-sdk/router       OAS → Hono/Express 라우터 스텁 [downstream]
    client/        @oa-sdk/client       OAS → fetch 클라이언트 SDK + 인증 + 재시도 [downstream]
    ftp-contract/  @oa-sdk/ftp-contract Functional Test Platform exchange contract [downstream]
    authoring-kit/ @oa-sdk/authoring-kit Authoring guide, 4-stage .tsp compiler, workspace-scan/v1 scanner, Spec Vault VCS [downstream]
    dpm/           @oa-sdk/dpm          Relationship-first Data Pseudonymization Manifest toolkit [maintenance]
    personas/      @oa-sdk/personas     Data Persona trait registry + persona matrix + validator [maintenance]
    typia-mock/    @oa-sdk/typia-mock   typia ILlmApplication 검증 서버 [maintenance]
    logical-erd-contract/ @oa-sdk/logical-erd-contract logical ERD artifact contract [maintenance]
    typespec-erd/  @oa-sdk/typespec-erd TypeSpec logical ERD prototype + oa-erd CLI [maintenance]
    typespec-tooling/ @oa-sdk/typespec-tooling TypeSpec IDE tooling + linter [maintenance]
    ttsc-compile-fixture/ @oa-sdk/ttsc-compile-fixture isolated TS 7 compiler fixture [maintenance]
  apps/
    nestjs-ref/    @oa-sdk/nestjs-ref NestJS reference implementation
    playground/    @oa-sdk/playground 통합 테스트 + 데모
    preview/       @oa-sdk/preview Vite 프리뷰 웹앱 (SW mock + 코드 생성)
    spec-lens/     @oa-sdk/spec-lens-ui spec observation UI
    fastapi-ref/   pnpm workspace가 아닌 FastAPI reference implementation
  crates/
    spec-vault-rs/ spec-vault         Rust Data-Plane (rayon scanner, rusqlite WAL, SVPK01 zstd packs, axum server, STDIO MCP)
  docs/
    guides/        유저 가이드 (use-cases 포함)
    internal/      프로젝트 관리 SSOT
    references/    OAS 3.2 스펙 분할본
```

The physical inventory and release track are authoritative in `docs/internal/release-policy.json`.
The dependency graph below names boundary-relevant edges; peer, chunk, collab, telemetry, and
other downstream packages are grouped rather than omitted from the workspace inventory.

## 패키지 카테고리

| Scope tier | 패키지 | 소유 범위 |
|---|---|---|
| Core Platform | `@oa-sdk/core`, `@oa-sdk/openapi-projection-contract`, `@oa-sdk/typespec-decorators`, `@oa-sdk/schemas`, `@oa-sdk/parser`, `@oa-sdk/codegen`, `@oa-sdk/spec-lens`, `@oa-sdk/spec-lens-contract`, `@oa-sdk/ast-sync`, `@oa-sdk/tools` | TypeSpec authoring/승격과 OpenAPI artifact/intake, 파싱·검증·생성·변경 관측, AST adapter, MCP/CLI 도구 브릿지. Downstream runtime은 계약을 소비하지만 이 방향을 결정하지 않는다. |
| Downstream Integration | `@oa-sdk/router`, `@oa-sdk/client`, `@oa-sdk/mock-server`, `@oa-sdk/rpc`, `@oa-sdk/popup-bridge`, `@oa-sdk/ftp-contract`, `@oa-sdk/authoring-kit` 및 peer/chunk/collab/telemetry 패키지 | Core 계약을 server stub, fetch client, mock/procedure/runtime integration, `.tsp` authoring compiler · Spec Vault VCS로 소비하고 호환성을 증명 |
| Maintenance-only | `@oa-sdk/dpm`, `@oa-sdk/personas`, `@oa-sdk/typia-mock`, `@oa-sdk/logical-erd-contract`, `@oa-sdk/typespec-erd`, `@oa-sdk/typespec-tooling`, `@oa-sdk/ttsc-compile-fixture` | 기존 계약의 security, compatibility, migration 유지. Logical ERD는 bounded exchange contract이고 신규 기능은 scope reactivation 전까지 금지 |
| Apps/reference | `@oa-sdk/nestjs-ref`, `@oa-sdk/playground`, `@oa-sdk/preview`, `@oa-sdk/spec-lens-ui` | reference, E2E, preview, UI consumer surface. library ownership 없음 |

`@oa-sdk/dpm`은 API 스펙 패키지의 확장이 아니라 논리 데이터 계약 패키지다. DB catalog나
OpenAPI projection은 구조적 evidence로만 소비하고, approved relationship과 namespace 정책은
DPM manifest와 Relationship Registry가 소유한다. 물리 FK 생성, DB migration, production data
rewrite는 기본 책임이 아니며, 필요하면 recommendation 또는 별도 runtime phase로 분리한다.

`@oa-sdk/personas`도 data-governance domain에 속하고, `@oa-sdk/typia-mock`은 독립 experiment다.
이 package들이 OpenAPI를 입력으로 사용하거나 Core utility에 의존하더라도 Core Platform
ownership을 갖지는 않는다.

## 의존 그래프

```
openapi-projection-contract (0 의존)
core (0 의존)
schemas      ← parser (build-time TypeSpec validation; source/artifact ownership remains independent)
parser       ← core + openapi-projection-contract
codegen      ← core + parser + openapi-projection-contract (+ router, client, mock-server: dev/test-only; no runtime edge)
spec-lens    ← parser + codegen
spec-lens-contract (0 의존)

-- downstream integration boundary --
mock-server  ← core + parser
router       ← core + parser
client       ← core + parser
rpc          ← surface-ir (procedure contract runtime; downstream consumer)
authoring-kit ← codegen (TypeSpec compilation frontend; pure edge `./vault-edge` depends only on `zod`)
popup-bridge ← independent browser runtime; no API contract ownership

-- independent downstream boundary --
dpm          ← openapi-projection-contract
ftp-contract ← independent Functional Test Platform exchange boundary
personas     ← 독립
typia-mock   ← core + parser (+ typia: peer)
logical-erd-contract ← 독립 logical ERD artifact contract
typespec-erd ← logical-erd-contract + TypeSpec compiler
ttsc-compile-fixture ← TS 7 compiler fixture (bulk task 제외)
```

Dependency direction과 product ownership은 동일한 개념이 아니다. Maintenance-only package가
Core package를 import해도 Core roadmap에 포함되지 않으며, Core package는 새 기능을 위해
maintenance package에 의존해서는 안 된다.

## Release-policy dependency boundary

`pnpm check:release-policy`의 Policy v5 track boundary가 실제 `package.json` graph를 판정하는
실행 기준이다. 현재 runtime graph는 다음 방향으로 정리된다.

| Graph class | 현재 runtime edge | 의미 |
|---|---|---|
| Downstream → Core | `client`/`router`/`mock-server` → `core`, `parser`; `authoring-kit` → `codegen`; `rpc` → `surface-ir`; `mcp-mesh` → `tools`; `telemetry` → `core` | Downstream은 Core 계약·IR·도구 표면을 소비한다. |
| Maintenance → Core | `dpm` → `openapi-projection-contract`; `typia-mock` → `core`, `parser` | 유지보수/호환성 경계가 Core primitive를 소비한다. |
| Core → Downstream runtime | 없음 | Core product runtime은 Downstream을 runtime dependency로 끌어오지 않는다. |
| Core → Downstream development | `codegen`의 router/client/mock peer·dev surface, `tools`의 chunk/peer test surface | 개발·통합 검증에만 허용되는 참조이며 release runtime graph가 아니다. |

`pnpm check:release-policy`는 이 방향, workspace protocol, track 분류, unclassified package,
private/distribution candidate 및 root command filter를 함께 검증한다. 이 표에 없는 새로운
workspace edge가 생기면 먼저 release policy와 scope 문서를 갱신하고, Core→Downstream runtime
edge는 추가하지 않는다.

## 향후 분리 경계

Markdown editor와 GitLab agent operations는 2026-07-11에 각각 `markdown-editor`와
`gitlab-agent-ops` 저장소로 추출했다. 현재 monorepo에 남은 후보는 다음과 같다.

| 후보 | 이동 대상 | 현재 호환 경계 |
|---|---|---|
| `data-governance` | `@oa-sdk/dpm`, `@oa-sdk/personas` | projection contract와 OpenAPI artifact interface |
| experiment/archive | `@oa-sdk/typia-mock` | public entrypoint와 optional typia peer contract |

Extraction 전 migration은 package name/import compatibility와 소비자 검증을 보존해야 한다.
신규 non-core feature를 이유로 extraction을 미루거나 package 간 역의존을 추가하지 않는다.

## 패키지별 주요 파일

→ 상세: [api-index.md](../api-index.md) (SSOT)

### @oa-sdk/core

| 파일 | 역할 |
|------|------|
| `src/strings.ts` | pascalCase, escapeKey, toColonPath |
| `src/codegen-utils.ts` | collectTypeNames |
| `src/format.ts` | formatGeneratedTs (코드 자동 정렬) |
| `src/response-utils.ts` | pickDefaultStatus |
| `src/http.ts` | createHttpServer, writeJson, readRaw, readJsonBody, ApiError, ApiErrorDetail |

### @oa-sdk/openapi-projection-contract

| 파일 | 역할 |
|------|------|
| `src/index.ts` | OpenApiProjectionResult, projection profile semantics, projection metadata extension constants, dependency-light validation |

### @oa-sdk/parser

| 파일 | 역할 |
|------|------|
| `src/types/*.ts` | OAS 3.2 전체 타입 (§별 13파일) |
| `src/types.ts` | ParsedDocument IR |
| `src/parse.ts` | parseDocument() 풀 파서 (Node/full pipeline entry) |
| `src/parse-core.ts` | pipeline 후 OAS 객체 또는 browser no-deref 객체를 ParsedDocument IR로 구성하는 순수 코어 |
| `src/browser.ts` | 브라우저 안전 parser entry. no-deref parse + query/fold/route match + internal-only deref |
| `src/deref-internal.ts` | 파일시스템 없이 internal `$ref`만 인라인 전개 |
| `src/route-index.ts` | parseDocument와 loadSchema가 공유하는 route-index builder (paths → RouteIndex, webhooks 별도 추출) |
| `src/schema-loader.ts` | loadSchema() = pipeline + 공유 route-index builder, route-match re-export |
| `src/schema-loader-browser.ts` | browser no-deref RouteIndex loader |
| `src/route-match.ts` | HTTP_METHODS + RouteIndex matchRoute() |
| `src/deref.ts` | $ref 역참조 + 순환 감지 |
| `src/fold.ts` | SchemaAlgebra + foldSchema() |
| `src/pipeline.ts` | SpecPass[] 파이프라인 |
| `src/lint.ts` | 자체 OAS 3.2 린터 |
| `src/query.ts` | findOperation, findByTag, describeApi |

### @oa-sdk/schemas

| 파일 | 역할 |
|------|------|
| `typespec/main.tsp` | production TypeSpec schema source |
| `typespec/version.tsp`, `typespec/{common,auth,health,me,users,world-model}.tsp` | contract version와 production domain source modules |
| `typespec/oa-sdk.typespec-bundle.json` | production TypeSpec bundle manifest |
| `typespec/accepted-restored-drift.json` | reviewed restored-vs-reference drift manifest |
| `src/fragments/**/*.yaml` | Definition Builder rollback/reference fragments |
| `src/targets/*.yaml` | Definition Builder rollback/reference target configs |
| `src/openapi.yaml`, `src/profiles/*.yaml`, `src/domains/*/spec.yaml` | legacy merge reference material |
| `scripts/downgrade-3.1.ts` | 3.2→3.1 다운그레이드 |

### @oa-sdk/dpm

| 파일 | 역할 |
|------|------|
| `src/schema/` | DPM manifest JSON Schema, schema identity, syntax contract |
| `src/catalog/` | PostgreSQL/OpenAPI projection 기반 catalog snapshot model과 freshness hash |
| `src/discovery/` | 실행 불가능한 relationship candidate report |
| `src/registry/` | approved/proposed/rejected/deprecated/superseded relationship snapshot lifecycle |
| `src/model/` | logical entity, canonical key, relationship namespace model |
| `src/validator/` | REL/SAF semantic diagnostics without source DB access |
| `src/compiler/` | validated manifest + catalog + registry → compiled plan |
| `src/dry-run/` | raw sensitive value 없는 impact report |
| `src/gateway/` | DPM 관리 HTTP surface의 OpenAPI artifact |
| `src/publishing/` | AI schema context와 physical FK recommendation output |

### @oa-sdk/personas

| 파일 | 역할 |
|------|------|
| `src/profiles/*.profile.yaml` | 도메인별 persona profile |
| `src/data-models/*.persona.yaml` | 데이터 모델 persona matrix |
| `src/kind.ts` | persona kind taxonomy |
| `src/generate-tests.ts` | profile 기반 테스트 생성 보조 |

### @oa-sdk/mock-server

| 파일 | 역할 |
|------|------|
| `src/core/request-validator.ts` | 요청 검증 orchestration, content type, parameter/body/XML/multipart 처리 |
| `src/core/request-validation/schema-compiler.ts` | AJV compiler/cache와 schema validation error 정규화 |
| `src/core/request-validation/security.ts` | OAS security requirement의 credential-presence 검증과 cookie 파싱 |
| `src/core/request-validation/parameters.ts` | deserialized parameter의 primitive coercion과 schema validation |
| `src/core/response-picker.ts` | 응답 선택 + headers 전달 |
| `src/core/generate.ts` | 최소 값 생성 (Faker 미사용) |
| `src/core/stream.ts` | SSE/NDJSON 스트리밍 |
| `src/core/route-filter.ts` | 라우트 필터 (paths/operations/tags/custom) |
| `src/adapters/msw.ts` | MSW 어댑터 + createMswMockServer (override 지원) |
| `src/adapters/node-http.ts` | Node HTTP 어댑터 + response override |
| `src/browser.ts` | 브라우저용 엔트리 (Node.js 의존성 없음) |
| `src/testing.ts` | createTestClient + createCoverageTracker |

### @oa-sdk/codegen

| 파일 | 역할 |
|------|------|
| `src/zod-to-schema.ts` | Zod 4 → OAS Schema |
| `src/typegen/schema-to-ts.ts` | OAS → TypeScript 타입 (JSDoc 제약, readonly, deprecated, annotations) |
| `src/typegen/generate-types.ts` | ParsedDocument → TS 파일 (schema/Op 중복 방지) |
| `src/typegen/browser.ts` | 브라우저 안전 typegen entry. in-memory spec만 처리하고 외부 파일 ref graph는 import하지 않음 |
| `src/drizzle/extractor.ts` | Drizzle 테이블 감지 |
| `src/drizzle/converter.ts` | Drizzle → Zod 변환 |
| `src/cli/index.ts` | oa-gen CLI 디스패치 (커맨드 모듈 기반) |
| `src/cli/commands/*.ts` | oa-gen 커맨드 모듈과 optional `reference-check` probe |
| `src/cli/lib/*.ts` | CLI 공유 유틸 (types, args, load-spec, output, help, run, try-import) |
| `src/apitomy/index.ts` | 선택적 `@apitomy/data-models` reference adapter — 문서 I/O, 비교 진단, OAS 3.x → oa-sdk ParsedDocument probe |
| `src/cli/commands/reference-check.ts` | oa-sdk primary 결과와 Apitomy reference 결과를 비교하는 명시적 opt-in CLI |

Apitomy reference 계층은 `@oa-sdk/codegen/apitomy` subpath로 노출된다. Apitomy Data Models는
optional peer이며, 설치되지 않은 환경에서도 `@oa-sdk/codegen`의 기본 build/test/typecheck가
동작해야 한다. `@apitomy/data-models@3.1.3`는 실제 reference fixture를 실행하기 위한
dev dependency일 뿐 runtime 판정 의존성이 아니다. 이 계층은 Apitomy 문서 모델을 source of truth로 승격하지 않고, 현재
OpenAPI 3.2 parser/IR·governance pipeline과 결과를 비교하는 thin reference adapter만 소유한다.
검증 gate는 항상 oa-sdk 결과가 소유하며, 명시적 `reference-check`에서만 Apitomy 결과를 함께
관찰한다. 상세 결정은
[ADR-011](./011-apitomy-compatibility-boundary.md)을 따른다.

### @oa-sdk/router

| 파일 | 역할 |
|------|------|
| `src/generate-router.ts` | Node entry: external `$ref`를 포함한 OAS 입력을 파싱 후 renderer 호출 |
| `src/generate-router-renderer.ts` | browser-safe 공통 OAS → Hono/Express 라우터 renderer |
| `src/browser.ts` | browser entry: in-memory spec만 파싱 후 공통 renderer 호출 |

### @oa-sdk/client

| 파일 | 역할 |
|------|------|
| `src/generate-client.ts` | Node entry: external `$ref`를 포함한 OAS 입력을 파싱 후 renderer 호출 |
| `src/generate-client-renderer.ts` | browser-safe 공통 fetch client renderer |
| `src/runtime-schema.ts` | generated client의 경량 runtime schema와 schema serialization |
| `src/request-contract.ts` | request body/parameter validation 코드 생성 |
| `src/error-contract.ts` | typed ClientError guard와 error schema entry 생성 |
| `src/retry-policy.ts` | operation retryability 결정 |
| `src/browser.ts` | browser entry: in-memory spec만 파싱 후 공통 renderer 호출 |

### @oa-sdk/typia-mock

| 파일 | 역할 |
|------|------|
| `src/types.ts` | ILlmApplication/ILlmFunction 호환 타입 + ValidationResult |
| `src/core/validator.ts` | 3단계 파이프라인 (parse → coerce → validate) |
| `src/core/generate.ts` | typiaGenerateAlgebra + foldSchema 기반 mock 데이터 생성 |
| `src/core/function-registry.ts` | ILlmApplication 함수 조회 |
| `src/server/node-http.ts` | HTTP 검증 서버 (GET /functions, POST /validate, POST /call) |

### @oa-sdk/spec-lens

| 파일 | 역할 |
|------|------|
| `src/application/` | snapshot refresh, graph, diff, timeline query use cases |
| `src/infrastructure/` | GitHub/GitLab/local file source adapters, SQLite cache |
| `src/presentation/http/server.ts` | HTTP presentation adapter |
| `src/cli.ts` | spec observation CLI entry |

### @oa-sdk/spec-lens-contract

| 파일 | 역할 |
|------|------|
| `src/index.ts` | spec-lens HTTP response types, schema versions, browser-safe response guards |

`@oa-sdk/spec-lens` backend와 `apps/spec-lens` UI가 공유한다. Node/SQLite/Hono 의존성은 이
계약 패키지에 들어가지 않으며, UI는 복제된 wire type 대신 이 패키지를 import한다.

### @oa-sdk/authoring-kit & crates/spec-vault-rs

| 파일 | 역할 |
|---|---|
| `packages/authoring-kit/src/compiler/` | 4단계 TypeSpec (`.tsp`) SSOT 컴파일러 (`frontend`, `pragma`, `ir`, `validator`, `emitters`) |
| `packages/authoring-kit/src/scanner-core.ts`, `src/scanner.ts` | `.spec-vault` 비의존 로컬 검증 스캐너 (`workspace-scan/v1`: `.vaultignore`, `stat` 캐시, 섹션 diff) |
| `packages/authoring-kit/src/vault/` | Local-First `.spec-vault` CAS, 3-런타임 포트(`./vault-edge`), `bun-graph-db` 시맨틱 그래프 투영, `spec-vault-sync/v1` |
| `packages/authoring-kit/src/cli/index.ts` | `oa-authoring` CLI (`tsp`, `guide`, `blueprint`, `pins`, `seal`, `scan`, `vault`) |
| `crates/spec-vault-rs/src/` | Rust Data-Plane (`hash`, `scanner`, `store`, `manager`, `diff`, `server`, `mcp`, `main`) |

전체 인터페이스·불변식·검증 매트릭스는 [Authoring Kit 구현 관리 원장](../authoring-kit-implementation-ledger.md)을 정본으로 참조한다.
