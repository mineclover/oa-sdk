# OA-SDK 고도화 · Evidence Flow 관계 그래프 · 미싱링크 검증 기초 규격 및 라이프사이클 아키텍처

본 문서는 `oa-sdk` 계약을 출발점으로 **모듈 설계 → 4계층 프롬프트 설계 → 격리 반영(HITL) → 파이프라인 운영**에 이르는 전체 라이프사이클과, `evidence-flow` 관계 그래프의 `md-meta` 작성 구조 및 `spec-management-platform` 기반 2계층 미싱링크(Missing-Link) 검증 기초 규격을 정의합니다.

- 상위 예제: [Authoring OA-SDK Overview](./README.md)
- `spec-ops` 파이프라인: [Spec-Ops Hub](./spec-ops/docs/README.md)
- 1순위 오케스트레이션 (Mastra + Vercel AI SDK v7): [ORCHESTRATION.md](./spec-ops-agent-evals/ORCHESTRATION.md)
- 슬롯 필링 절차 엔진 기초 규격 (`md-meta-procedure-blueprint/v1`): [PROCEDURE-BLUEPRINT-SPEC.md](./PROCEDURE-BLUEPRINT-SPEC.md)
- `evidence-flow` 관계 그래프 워크스페이스: [evidence-flow-graph README](./evidence-flow-graph/README.md)

---

## 1. `oa-sdk` 고도화 전체 라이프사이클 리뷰

```mermaid
flowchart LR
    M["1. 모듈 설계 (oa-sdk TypeSpec SSOT · md-meta-core · evidence-flow)"] --> P["2. 4계층 프롬프트 설계 (L0 Invariant → L1 Recipe+Ref → L2 Specimen → L3 Context+Fix)"]
    P --> R["3. 반영·검증 루프 (Isolated Staging → Mastra .dountil 5-Gate → HITL suspend/resume → Atomic Commit)"]
    R --> O["4. 파이프라인 운영 (OpenAI GPT-6 cost-first · Langfuse Generation+v3 Scores · AI SDK v7 SSE Studio)"]
    O -->|Feedback / Drift| P
```

### 1.1 모듈 설계 (경계와 소유권)

| 계층 / 모듈 | 소유자 (SSOT) | 핵심 역할 | 금지 경계 |
| :--- | :--- | :--- | :--- |
| **API · 타입 계약** | `oa-sdk` (`typespec/main.tsp` → `@oa-sdk/codegen` · `@oa-sdk/client` · `@oa-sdk/router` · `@oa-sdk/mock-server`) | HTTP/프로토콜 와이어 계약, JSON Schema 2020-12, `http-rest`/`in-process-fetch`/`mock-fetch` 3-프로토콜 어댑터 | 도메인 의미 동치 추론이나 문서 파서 규칙 직접 내장 금지 |
| **문서 메타 · 그래프 · 미싱링크** | `spec-management-platform` (`@spec-platform/md-meta-core`, `spec-platform meta`) | 3-Tier `MD + YAML` 파싱, Layer 1.5 `collectHeadingsBySchema`, `section-ref`/`resource-path` 연결성, `meta graph --broken/--orphans`, `DomainHooks` | 도메인별 의미 규칙을 Layer 1 파서에 하드코딩 금지 |
| **표준 가이드 · 해시 · 트랜스포트 · Vault 코어** | **`@oa-sdk/authoring-kit`** ([README](../../packages/authoring-kit/README.md) · [표준 가이드](../../docs/guides/authoring-kit-standard.md) · [Spec Vault](../../docs/guides/spec-vault-vcs.md)) | 선언형 가이드(`guide`), 섹션 6.4 해시(`hash-spec-v1`: RapidHash V3 + BLAKE3), 업스트림 핀(`pins`), 4대 트랜스포트(`transports`), 공유 프롬프트 팩(`prompt-pack`), 절차 청사진(`blueprint`), GPT-6 모델 라우팅(`routing`), 4단계 `.tsp` 컴파일러(`tsp`/`compiler`), 독립 스캐너(`scanner`), Local-First/원격 동기화 Spec Vault(`vault`/`vault-edge`), `oa-authoring` CLI | LLM SDK/Mastra 의존성 직접 혼입 금지 (`@oa-sdk/codegen` + `zod`만 의존, `spec-ops-agent-evals`는 얇은 심으로 소비) |
| **에이전트 오케스트레이션 · UI** | [spec-ops-agent-evals](./spec-ops-agent-evals/README.md) (`Mastra` + `Vercel AI SDK v7` `/v1/responses`) | `@oa-sdk/authoring-kit` 소비 + 동적 레시피 조회/컴파일([recipe-studio.ts](./spec-ops-agent-evals/src/recipe-studio.ts)), 4계층 컴파일러([prompt-architecture.ts](./spec-ops-agent-evals/src/prompt-architecture.ts)), 플랫폼 어댑터([meta-platform-adapter.ts](./spec-ops-agent-evals/src/meta-platform-adapter.ts)), Mastra DAG 컴파일러([procedure-dag-compiler.ts](./spec-ops-agent-evals/src/procedure-dag-compiler.ts)), `UIMessageStream` Studio([studio-server.ts](./spec-ops-agent-evals/src/studio-server.ts)) | 비격리 디스크 직접 쓰기, 레거시 `provider.chat(` 호출, 시크릿 로그 노출 금지 |
| **계산 흐름 · 표현 투영** | `evidence-flow` + [evidence-flow-graph](./evidence-flow-graph/README.md) | `ef-node`/`ef-edge`/`ef-store-fsm`/`ef-evidence-binding` 정형 명세 → `.flow` + `.purpose.json` 결정적 투영 → `evidence-studio-cli diagram` 검증 | 계산 코어(`flow-core`)에 네트워크/DB I/O 혼입 금지 |

### 1.2 프롬프트 설계 (`L0`–`L3` 결정적 합성)

[prompt-architecture.ts](./spec-ops-agent-evals/src/prompt-architecture.ts) (`buildLayeredAuthoringPrompt`)는 모델이 바뀌어도(`gpt-6-luna` ↔ `gpt-6.1-terra` ↔ `gpt-6.2-sol`) 출력 편차를 없애기 위해 프롬프트를 4계층으로 고정 조립합니다.

1. **`L0` 불변 시스템 계약**: JSON 단일 객체(`{ summary, files }`), 전체 파일 출력(부분 생략 금지), `docs/` 상대 경로 제한, Axis A(`to:` 헤딩 소유 필드 YAML 중복 금지), 연결성(`section-ref` / `resource-path`) 강제.
2. **`L1` 동적 레시피 · 참조 계약 (`renderRecipePromptContract`)**: `registry.json`에서 매칭된 레시피의 필수 Frontmatter, Section 필드(`pattern`, `enumValues`), `role=section-ref`의 `targets=[targetSchemas]`, `role=resource-path`, Layer 1.5 `collectHeadings` 슬롯을 자동 주입합니다.
3. **`L2` 자동 합성 최소 스니펫 (`synthesizeMinimalRecipeSpecimen`)**: 활성 레시피의 필수 필드와 수집 헤딩만으로 도메인 하드코딩 없는 최소 유효 YAML + Markdown 표본을 즉석 생성합니다.
4. **`L3` 워크스페이스 컨텍스트 + 실패 복구 체크리스트**: 관련 문서 원문과 재시도 시 `formatGateRemediationFeedback` / `formatMissingLinkRemediationFeedback` 진단 체크리스트를 누적 주입합니다.

### 1.3 반영(Reflection & Atomic Commit) 구조

1. **격리 스테이징**: 모든 실행은 `/tmp/spec-ops-bench-*` 또는 `/tmp/ef-graph-studio-*` 임시 사본에서 시작합니다(`writeAgentOutputsSafely`로 `docs/` 밖 경로 탈출 차단).
2. **결정적 5-게이트 채점 + Mastra `.dountil()` 루프**:
   - Gate 1: `spec-platform meta check --strict --json` + `DomainHooks`
   - Gate 2: `ttsc-doc sync --check` (`spec-ops` 등 `ttsc-doc` 연동 워크스페이스)
   - Gate 3: `ttsc-doc doc audit --strict`
   - Gate 4: 과제 계약 / 어댑터 매트릭스 검증 (`runMetaQueryRecords`)
   - Gate 5: [missing-link-gate.ts](./spec-ops-agent-evals/src/missing-link-gate.ts) (`evaluateMissingLinkGate` — `release-gate` 패리티 + `meta graph --broken` + 고립 `orphans`)
3. **HITL `suspend` / `resume` 승인 게이트**: 5-게이트를 통과한 초안만 `InMemoryStore` 기반 `suspendPayload`(생성 파일 전문, 모델/시도 이력, Langfuse `traceId`)로 멈추고, 검토자가 `POST /api/studio/runs/:runId/resume` (`approved: true, commitToTarget: true`)로 승인할 때만 대상 워크스페이스(`docs/`, `config/`, `schemas/`)에 원자적으로 반영합니다.

### 1.4 파이프라인 운영 표준

- **모델 라우팅 (`cost-first` 기본, OpenAI `/v1/responses`)**: 평상시 작성은 `gpt-6-luna` (`effort: none`)가 `~6.5~10.3s` 1-shot으로 처리하고, 게이트 실패 시에만 한국어 진단 체크리스트와 함께 `gpt-6.1-terra` → `gpt-6.2-sol`로 자동 승격합니다. 모든 AI SDK v7 호출은 `provider.responses(modelId)`를 사용합니다.
- **관측성 (`@langfuse/otel`)**: [langfuse-telemetry.ts](./spec-ops-agent-evals/src/langfuse-telemetry.ts)가 루트 `chain` 스팬, 시도별 `generation` 스팬(`traceGeneration`), 9종 v3 스코어(`first_shot_passed`, `final_passed`, `gate_*`, `escalated`, `attempts_count`, `duration_ms`)를 `https://jp.cloud.langfuse.com`에 적재하고 `traceId` 기반으로 사후 실측 검증합니다.
- **실시간 UI 연결**: [studio-server.ts](./spec-ops-agent-evals/src/studio-server.ts)가 Vercel AI SDK v7 `createUIMessageStream` SSE 스트림으로 `spec-ops` 및 `evidence-flow-graph` 작성·레시피 컴파일·그래프/미싱링크 조회(`/api/studio/graph`)·승인 재개를 단일 콘솔에서 제공합니다.

---

## 2. `evidence-flow` 관계 그래프 `md-meta` 기초 규격

`evidence-flow`의 계산 모델과 사람용 목적 문서 경계를 [evidence-flow-graph](./evidence-flow-graph/README.md)의 **4종 `md-meta-schema-recipe/v1` 레시피**로 정규화합니다.

| 레시피 ID | ID 패턴 | 대상 개념 (`evidence-flow`) | 핵심 `section-ref` / `resource-path` | Layer 1.5 헤딩 슬롯 (`to:`) |
| :--- | :--- | :--- | :--- | :--- |
| **`ef-node`** ([ef-node.recipe.json](./evidence-flow-graph/schemas/ef-node.recipe.json)) | `^EFN-[A-Z0-9-]+$` | `flow`, `node`, `fn`, `extern_node`, `boundary` · 2x2 포트(`inPorts`, `sideInPorts`, `outPorts`, `sideEffectPorts`) | Frontmatter `sourceDsl` (`resource-path`) | `#### 역할 요약` → `roleSummary`<br/>`#### 포트 계약` → `portNotes` |
| **`ef-edge`** ([ef-edge.recipe.json](./evidence-flow-graph/schemas/ef-edge.recipe.json)) | `^EFE-[A-Z0-9-]+$` | `edges`, `switch`, `@primary`/`@secondary`/`@fallback`/`@emergency`, `@weight`, `when`, `transform`/`declassify` | `fromNode` → `[ef-node, ef-store-fsm]`<br/>`toNode` → `[ef-node, ef-store-fsm]` | `#### 전이 근거` → `edgeRationale` |
| **`ef-store-fsm`** ([ef-store-fsm.recipe.json](./evidence-flow-graph/schemas/ef-store-fsm.recipe.json)) | `^EFS-[A-Z0-9-]+$` | `store(scope: epoch\|session\|persistent)`, `@register`, `initialState`, `states`, `finalStates`, `allowedTransitions` | `ownerNode` → `[ef-node]` | `#### 상태 불변식` → `stateInvariants` |
| **`ef-evidence-binding`** ([ef-evidence-binding.recipe.json](./evidence-flow-graph/schemas/ef-evidence-binding.recipe.json)) | `^EFB-[A-Z0-9-]+$` | `PurposeDocument`, 구현 의무, `RuntimeObservation` 판정(`record_verified`, `pass`/`fail`/`inconclusive`) | `targetNodes` → `[ef-node, ef-store-fsm]`<br/>`targetEdges` → `[ef-edge]`<br/>`sourceArtifact` (`resource-path`, `proseLinkSync: error`) | `#### 검증 시나리오` → `scenarios` |

### 계산 코어 vs 표현 투영 불변식 ([project-evidence-flow.mjs](./evidence-flow-graph/scripts/project-evidence-flow.mjs))

1. **Flow DSL v2.2 결정적 생성**: 검증된 `ef-node` + `ef-edge` 기록으로부터 `module`, `enum Channel`, `node`, `flow SupportDesk`, `switch channel`, `edges` 블록을 결정적으로 합성해 Rust `evidence-studio-cli diagram`으로 직접 검증합니다 (`missingLinksCount === 0` 실측 완료).
2. **`PurposeDocument` sidecar 분리 투영**: 각 노드의 `#### 역할 요약`(`roleSummary`)과 간선의 `#### 전이 근거`(`edgeRationale`)는 `PurposeDocument.narrative.{nodeDescriptions, edgeDescriptions}`로만 투영되어 Flow DSL의 의미 지문을 훼손하지 않습니다.

---

## 3. `spec-management-platform` 기반 2계층 미싱링크 검증 기초 규격

[missing-link-gate.ts](./spec-ops-agent-evals/src/missing-link-gate.ts)는 **구조/참조 무결성(Layer A)** 과 **도메인 의미 배선 무결성(Layer B)** 두 계층으로 미싱링크를 검출합니다.

### Layer A — `md-meta-core` 네이티브 연결성 · 그래프 검증

| 진단 / 게이트 코드 | 검출 대상 | 유발 조건 예 |
| :--- | :--- | :--- |
| `DANGLING_SECTION_REF` | 끊어진 노드·간선·저장소 ID 참조 | `ef-edge.toNode: EFN-NONEXISTENT` |
| `SECTION_REF_SCHEMA_MISMATCH` | 허용되지 않은 대상 스키마 참조 (`targetSchemas` 위반) | `ef-edge.toNode: EFB-SUPPORT-PURPOSE` (`ef-node`/`ef-store-fsm` 아님) |
| `MISSING_RESOURCE_PATH` / `RESOURCE_CASE_MISMATCH` | 누락된 파일/대소문자 불일치 (`sourceDsl`, `sourceArtifact`) | `sourceArtifact: ../../specs/missing-flow.flow` |
| `PROSE_LINK_UNDECLARED` / `ORPHAN_RESOURCE_REF` | `--profile release-gate` 하 `ef-evidence-binding` 본문↔YAML 링크 불일치 (LINT-001/002) | YAML `sourceArtifact`가 본문 마크다운 링크에 없거나 미선언 로컬 링크 삽입 |
| `DUPLICATE_META_IDENTITY` | 워크스페이스 내 동일 ID 중복 | 동일 `id: EFN-CLASSIFIER` 2회 선언 |
| `GRAPH_BROKEN_EDGE` (`meta graph --broken`) | 그래프 엣지 해결 실패 (`broken: true`) | 미존재 타깃 엣지 검출 |
| `GRAPH_ORPHAN_NODE` (`meta graph --orphans`) | 연결되지 않은 고립 노드 (루트 옵저버 `ef-evidence-binding`은 `rootObserverNodes`로 분리) | 진입/진출 연결 없는 `EFN-ISOLATED` 추가 |

### Layer B — `evidence-flow` 의미 배선 Domain Hook ([check-ef-graph-semantics.mjs](./evidence-flow-graph/scripts/check-ef-graph-semantics.mjs))

| 도메인 훅 진단 코드 | 검증 규칙 (`meta query --json` 기반, 재귀 없음) |
| :--- | :--- |
| `EF_PORT_NAME_MISMATCH` | 간선의 `fromPort`/`toPort`가 출발/도착 노드의 `outPorts`/`sideEffectPorts` 및 `inPorts`/`sideInPorts`에 존재하지 않음 |
| `EF_UNWIRED_INPUT_PORT` | 비-경계(`nodeKind !== boundary`) 노드의 입력 포트에 인입 `ef-edge` 0건 |
| `EF_DEAD_END_OUTPUT_PORT` | 비-경계 노드의 출력/부수효과 포트에 진출 `ef-edge` 0건 |
| `EF_UNRESOLVED_STORAGE_READ` | `storeKind: store` 저장소에 선행 `write` 간선 없이 `read` 간선만 존재 |
| `EF_UNREACHABLE_FSM_STATE` | `storeKind: register`의 `initialState`에서 `allowedTransitions` BFS로 도달 불가한 상태 존재 |
| `EF_DEAD_END_FSM_SINK` | `finalStates`가 아닌 FSM 상태에서 진출 전이 0건 |
| `EF_OPAQUE_EXTERNAL_GAP` | `nodeKind: extern_node`가 활성 `ef-evidence-binding.targetNodes`에 미포함 |

> 위 7종 미싱링크 카테고리 전체에 대해 [evidence-flow-missing-links.test.ts](./spec-ops-agent-evals/tests/evidence-flow-missing-links.test.ts) 음성 매트릭스 테스트 및 GPT-6(`gpt-6-luna`, `cost-first`) 라이브 1-shot 추가 검증을 통과했습니다.

---

## 4. 검증 및 운영 실행 명령

```bash
# 1. evidence-flow-graph 구조 + 2계층 미싱링크 엄격 검사
node /Users/junwoobang/workflow/spec-management-platform/packages/platform-cli/dist/index.js meta check \
  --root examples/authoring-oa-sdk/evidence-flow-graph/docs \
  --domain-profile examples/authoring-oa-sdk/evidence-flow-graph/config/profile.json \
  --strict --json

# 2. md-meta -> Flow DSL v2.2 & PurposeDocument 투영 + Rust evidence-studio-cli 검증
node examples/authoring-oa-sdk/evidence-flow-graph/scripts/project-evidence-flow.mjs \
  --root examples/authoring-oa-sdk/evidence-flow-graph/docs \
  --schemas-dir examples/authoring-oa-sdk/evidence-flow-graph/schemas \
  --profile examples/authoring-oa-sdk/evidence-flow-graph/config/profile.json \
  --verify-cli --json

# 3. 전체 오프라인 회귀 (eval-harness + studio-pipeline + evidence-flow-missing-links)
cd examples/authoring-oa-sdk/spec-ops-agent-evals
pnpm run typecheck && pnpm run test

# 4. 통합 Studio 서버 실행 (spec-ops & evidence-flow-graph 전환 + HITL + Graph API)
pnpm run studio:serve -- --port 8788
```
