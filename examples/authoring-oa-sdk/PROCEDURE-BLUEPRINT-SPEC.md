# `md-meta-procedure-blueprint/v1` — 슬롯 필링(Slot-Filling) 절차 엔진 기초 규격

본 문서는 **웹 페이지 구현 · 소설/시나리오 작성 · 캐릭터 디테일 구축 · Evidence Flow 관계 그래프**처럼 서로 다른 저작 플랫폼의 작업 절차를 미리 **유향 비순환 그래프(DAG) 절차 청사진(`ProcedureBlueprint`)** 으로 선언하고, 각 단계마다 비어 있는 칸(`OpenSlot`)만 스캔해 비파괴적으로 채워 넣은 뒤(`meta set` / `meta prose`) 미싱링크 게이트로 검증하는 **Slot-Filling Procedure Engine Core** 규격을 정의합니다.

- 상위 개요: [Authoring OA-SDK Overview](./README.md) · [`@oa-sdk/authoring-kit`](../../packages/authoring-kit/README.md) · [Authoring Kit 표준 가이드](../../docs/guides/authoring-kit-standard.md)
- 전체 라이프사이클 아키텍처: [LIFECYCLE-ARCHITECTURE.md](./LIFECYCLE-ARCHITECTURE.md)
- 오케스트레이션 비교(Mastra + AI SDK v7): [ORCHESTRATION.md](./spec-ops-agent-evals/ORCHESTRATION.md)
- 정본 JSON Schema 2020-12 (`@oa-sdk/authoring-kit`): [authoring-guide.v1.schema.json](../../packages/authoring-kit/schemas/authoring-guide.v1.schema.json) · [procedure-blueprint.v1.schema.json](../../packages/authoring-kit/schemas/procedure-blueprint.v1.schema.json) · [prompt-pack.v1.schema.json](../../packages/authoring-kit/schemas/prompt-pack.v1.schema.json)
- 기준 블루프린트 · 프롬프트 팩(`evidence-flow-graph`): [evidence-flow-procedure.procedure.json](./evidence-flow-graph/blueprints/evidence-flow-procedure.procedure.json) · [evidence-flow-prompts.prompt-pack.json](./evidence-flow-graph/prompts/evidence-flow-prompts.prompt-pack.json)
- 멀티도메인 참조 블루프린트: [meeting-hitl-ledger.procedure.json](./spec-ops-agent-evals/blueprints/meeting-hitl-ledger.procedure.json) · [video-projection-workbench.procedure.json](./spec-ops-agent-evals/blueprints/video-projection-workbench.procedure.json) · [novel-episode-handoff.procedure.json](./spec-ops-agent-evals/blueprints/novel-episode-handoff.procedure.json)
- 코어 라이브러리 구현체(`@oa-sdk/authoring-kit`): [guide.ts](../../packages/authoring-kit/src/guide.ts) · [hash-spec-v1.ts](../../packages/authoring-kit/src/hash-spec-v1.ts) · [pins.ts](../../packages/authoring-kit/src/pins.ts) · [transports.ts](../../packages/authoring-kit/src/transports.ts) · [blueprint.ts](../../packages/authoring-kit/src/blueprint.ts) · [prompt-pack.ts](../../packages/authoring-kit/src/prompt-pack.ts) · [routing.ts](../../packages/authoring-kit/src/routing.ts) · [tsp.ts](../../packages/authoring-kit/src/tsp.ts) · [compiler](../../packages/authoring-kit/src/compiler/index.ts) · [scanner.ts](../../packages/authoring-kit/src/scanner.ts) · [vault](../../packages/authoring-kit/src/vault/index.ts)

---

## 1. 핵심 개념과 5-계층 구조

```mermaid
flowchart LR
    B["1. ProcedureBlueprint (DAG Stages & AuthoringPlatformAdapterSpec)"] --> S["2. OpenSlotScanner (meta query + meta headings + MissingLinkGate)"]
    S -->|Empty / Placeholder / Broken-Ref / Uncollected| C["3. ContextSlicer (Upstream Ancestors + Recipe Schema Brief + idsByRecipe)"]
    C --> F["4. Mastra .dountil() SlotFiller (AI SDK v7 Structured Patch OR Manual Form)"]
    F -->|Non-Destructive Patch| P["5. meta set + meta prose (Axis A Guard) -> Re-Scan & HITL suspend/resume"]
    P -->|Fail -> Escalate / Fix| F
```

1. **`ProcedureBlueprint` (`md-meta-procedure-blueprint/v1`)** — [procedure-blueprint.ts](./spec-ops-agent-evals/src/procedure-blueprint.ts):
   - **`platform` (`AuthoringPlatformAdapterSpec`)**: 대상 저작 플랫폼(`evidence-flow-graph`, `spec-ops`, `web-app`, `narrative-novel`, `character-bible`, `custom`), `docsSubdir`, `profileRelPath`, `schemasRelPath`, `authoringMode`(`form-and-prose | llm-guided | hybrid`), 후속 익스포터(`exportTargets`)를 선언합니다.
   - **`stages` (`ProcedureStageSpec[]`)**: `id`, `order`, `dependsOn`, `targetRecipes`, `requiredSlots`(`frontmatterPaths`, `sectionPaths`, `proseSlots`), `contextSlice`, `approvalGate`(`auto | hitl`), `qualityTier`(`cost-first | balanced | high-quality`)를 선언합니다.
   - **`validateProcedureBlueprint(blueprint, catalog?)`**: Kahn 위상 정렬로 순환 의존(`DEPENDENCY_CYCLE`), 미존재 의존(`UNKNOWN_DEPENDENCY`), 중복 ID(`DUPLICATE_STAGE_ID`), 미등록 레시피/슬롯을 결정적으로 검증합니다.
   - **`exportProcedureBlueprintJsonSchema()`**: Zod v4 SSOT에서 순수 JSON Schema 2020-12([procedure-blueprint.v1.schema.json](./spec-ops-agent-evals/schemas/procedure-blueprint.v1.schema.json))를 직접 생성합니다.

2. **`OpenSlotScanner` & `ContextSlicer`** — [open-slot-scanner.ts](./spec-ops-agent-evals/src/open-slot-scanner.ts):
   - `spec-platform meta query --json` + `meta headings --json` + `evaluateMissingLinkGate`를 결합하여 엔티티별 미완성 슬롯(`OpenSlot[]`)을 결정적으로 추출합니다.
   - **오픈 슬롯 사유(`OpenSlotReason`)**: `missing`(필수값 누락/빈 배열), `placeholder`(`TBD`/`<TBD>`/`TODO`/`미정` 등 자리표시자), `uncollected`(필수 산문 헤딩 미작성), `broken-ref`(미싱링크 대상 부재), `schema-mismatch`(enum/pattern 불일치).
   - **Axis A 소유권 가드(`headingOwnedPaths`)**: `collectHeadingsBySchema`에서 `to: "<field>"`로 매핑된 필드([profile.json](./evidence-flow-graph/config/profile.json) 참고)는 `kind: 'prose'` 슬롯으로만 방출하며, 동일 경로를 `kind: 'section'` YAML 슬롯으로 중복 요구하지 않습니다.
   - **`candidateTargets`**: `section-ref` 슬롯마다 `refTarget.targetSchemas`에 해당하는 유효 대상 ID 목록(`id`, `recipeId`, `title`, `filePath`)을 자동 채워 UI 드롭다운 및 에이전트 참조 정합성을 보장합니다.
   - **`sliceUpstreamContext`**: 현재 단계의 위상 정렬 조상 단계 엔티티만 `upstreamFieldPaths`와 `maxUpstreamEntities` 상한으로 슬라이싱해 컨텍스트 비대화를 차단합니다.

3. **비파괴 슬롯 패치 · 공유 프롬프트 팩 · Mastra DAG 컴파일러**:
   - **공유 프롬프트 팩(`md-meta-prompt-pack/v1`)** — [prompt-pack.ts](./spec-ops-agent-evals/src/prompt-pack.ts): `core-md-meta-pack`(Axis A, `section-ref` grounding, no-placeholder 불변 규칙)과 도메인 확장 팩([evidence-flow-prompts.prompt-pack.json](./evidence-flow-graph/prompts/evidence-flow-prompts.prompt-pack.json))을 `extendsPackId` 상속으로 결합해 순수 Vercel AI SDK v7 `ModelMessage[]` + `system`을 생성합니다(전체 작성 [prompt-architecture.ts](./spec-ops-agent-evals/src/prompt-architecture.ts)과 슬롯 필링이 동일 프래그먼트 공유).
   - **플러그인 `MetaPlatformAdapter`** — [meta-platform-adapter.ts](./spec-ops-agent-evals/src/meta-platform-adapter.ts): `CliMetaPlatformAdapter`와 읽기 캐시/쓰기 자동 무효화 `CachedCliMetaPlatformAdapter`를 통해 `spec-platform meta` 호출 경계를 분리합니다.
   - **업스트림 Mastra DAG 컴파일러** — [procedure-dag-compiler.ts](./spec-ops-agent-evals/src/procedure-dag-compiler.ts): `computeTopologicalStrata()` 계층에 따라 단일 단계는 `.then()`, 조건부 분기는 `.branch()`, 독립 동위 단계는 `.parallel()`로 하나의 네이티브 Mastra 워크플로우로 컴파일하며, 실행 상태는 `stateSchema` + `RequestContext`로 관리합니다.
   - **단일 단계 슬롯 필러 & HITL 게이트** — [slot-filler-workflow.ts](./spec-ops-agent-evals/src/slot-filler-workflow.ts): `applySlotFillProposal`로 `meta set`/`meta prose` 비파괴 패치(`AxisAOwnershipError` 차단) 및 `mode: 'llm' | 'manual'`, `approvalGate: 'hitl'` `suspend/resume` 후 원자적 반영을 수행합니다.

---

## 2. 플랫폼 확장 매핑 (`web-app` · `narrative-novel` · `character-bible`)

동일한 엔진 코어 위에서 `AuthoringPlatformAdapterSpec`과 `*.recipe.json`만 교체하면 다음 저작 파이프라인을 코드 변경 없이 구성할 수 있습니다.

| `platformKind` | Stage 1 (선행 뼈대) | Stage 2 (구조/관계) | Stage 3 (디테일/산문) | Stage 4 (검증/HITL & Export) |
| :--- | :--- | :--- | :--- | :--- |
| **`evidence-flow-graph`** | `ef-node` (노드·포트·역할 요약) | `ef-edge` (방향 간선·전이 근거) | `ef-store-fsm` (상태 저장소·불변식) | `ef-evidence-binding` -> `.flow` + `.purpose.json` |
| **`web-app`** | `page-route` (라우트·레이아웃 계약) | `ui-component` (`section-ref` 바인딩·props) | `api-binding` (`oas`/`endpoint` 연결·에러 상태) | `a11y-e2e-check` -> React/Next/Worker 코드 생성 |
| **`narrative-novel`** | `world-rule` (세계관 제약·타임라인) | `plot-arc` (막/장 사건 의존성) | `scene-beat` (갈등/대사 산문 헤딩) | `continuity-gate` -> 원고/콘티 패키지 내보내기 |
| **`character-bible`** | `character-core` (아키타입·핵심 욕망) | `character-rel` (인물 간 관계 `section-ref`) | `voice-tone-guide` (말투/금기 산문 헤딩) | `persona-consistency` -> AI 캐릭터 프롬프트 카드 |

---

## 3. Studio HTTP / UIMessageStream API 엔드포인트

[studio-server.ts](./spec-ops-agent-evals/src/studio-server.ts)는 다음 절차 기반 엔드포인트를 제공합니다.

- `GET /api/studio/prompts?workspace=evidence-flow-graph`: 공용 `core-md-meta-pack` 및 워크스페이스 상속 프롬프트 팩 목록을 반환합니다.
- `GET /api/studio/procedures?workspace=evidence-flow-graph`: 등록된 `*.procedure.json`과 DAG 위상 정렬(`topologicalStrata`)·카탈로그 검증 결과를 반환합니다.
- `GET /api/studio/slots?workspace=...&blueprintId=...&stageId=...&entityId=...`: `OpenSlotScanner` 스캔 결과(`openSlots`, `candidateTargets`, `headingOwnedPaths`, `missingLinkReport`)를 반환합니다.
- `POST /api/studio/procedures/run/stream`: 청사진 전체 DAG(`.then()` / `.parallel()` / `.branch()`)를 단일 Mastra 워크플로우로 실행하고 진행 이벤트 및 HITL `suspend`를 스트리밍합니다.
- `POST /api/studio/procedures/runs/:runId/resume`: 중지된 DAG의 HITL 단계를 승인/반려하고 후속 단계와 최종 원자적 커밋까지 이어서 완료합니다.
- `POST /api/studio/stages/fill/stream`: AI(`mode: "llm"`) 또는 수동 폼(`mode: "manual"`, `manualProposals`)으로 단일 단계 슬롯 채우기를 실행합니다.
- `POST /api/studio/stages/runs/:runId/resume`: HITL 대기 중인 단일 단계를 승인/반려(`approved`, `commitToTarget`, `reviewerNote`)하고 원자적 커밋 후 최종 결과를 반환합니다.
- `GET /api/studio/pins`: `novel-engine-ts/contracts/md-meta/recipes/registry.json`(13종) 및 `google-tools/scripts/video-models-consumption/pin.json`(`65840c0`, 84/84) SHA-256 + BLAKE3 `transferSeal` 검증 리포트를 반환합니다.
- `GET /api/studio/meeting-events/proxy`: 루프백(`127.0.0.1` / `localhost`) 전용 `meeting-cli dashboard` `/api/events` SSE 릴레이 엔드포인트(`UIMessageStream` 출력, 비루프백 URL은 HTTP `400` 차단).

---

## 4. 오케스트레이션 통합 규격 (4대 트랜스포트 · Responses API · `hash-spec/v1`)

1. **OpenAI Responses API (`/v1/responses`) 단일화**:
   - 모든 OpenAI 모델 호출은 `@ai-sdk/openai`의 `provider.responses(modelId)`(`POST /v1/responses`)를 사용하며, 레거시 `/v1/chat/completions`(`provider.chat(`) 사용은 금지됩니다.
2. **4대 표준 실행 트랜스포트 (`stageKind`)** — `@oa-sdk/authoring-kit/transports` ([transports.ts](../../packages/authoring-kit/src/transports.ts)):
   - `slot-fill`(기본값): Workspace `OpenSlot` 스캔 → `.dountil()` / `meta set` · `meta prose` 패치 → `MissingLinkGate`.
   - `pm-dispatch-eval`: 도메인 불투명 L2 PM 프로토콜(`dispatchCompilePacket` / `dispatchEvaluateReturn`), 2축 적합성(`MATCHED` + `READY`) fail-closed 검증.
   - `cli-json-step`: 서브프로세스 JSON CLI(`writing-cli` / `novel-cli` / `meeting-cli` / `md-workbench`), `pinnedMode: true`일 때 `VIDEO_MODEL_PROJECTION_SPEC_DIR` / `PIN_PATH` 환경변수 제거, `HELD` / 비-0 종료 코드 차단.
   - `mcp-agent-step`: 단일 STDIO MCP 서버(`novel-mcp` / `writing-mcp` / `meeting-mcp`) 격리 기동 및 JSON-RPC 2.0 `tools/call` 수행(교차 누출 0%).
   - `md-hitl-ledger`: `05-feedback-queue.md` 기반 비동기 HITL `suspend` / `resume` 및 `meeting-cli ledger --action sync` → `verify`(`@spec-platform/md-meta-core`) 실행.
3. **상관 Envelope · 네임스페이스 격리 · Zero Root Pollution**:
   - `CorrelationEnvelope`(`runId`, `workflowId`, `processId`, `meetingId?`, `traceId?`) 및 템플릿 보간(`{{runId}}`, `{{workflowId}}`, `{{processId}}`, `{{stagedDir}}`, `{{artifactDir}}`, `{{stage.<id>.output.*}}`)을 지원합니다.
   - **`CONF_` 충돌 가드**: `validateProcedureBlueprint()`가 동일 청사진 내 `pm-*`(`CONF-ART-*`)와 `meeting-*`(`CONF-01`) 혼용 시 `CONF_NAMESPACE_COLLISION` 오류를 발생시킵니다.
   - **Zero Root Pollution**: `assertSafeArtifactIsolationPath()`가 `novel-engine-ts/` 및 `google-tools/` 루트 직접 쓰기를 차단하고 격리 임시 디렉터리 또는 `artifacts/runs/<runId>/`만 허용합니다.
4. **섹션 6.4 해시 및 무결성 계약 (`hash-spec/v1`)** — `@oa-sdk/authoring-kit/hash-spec-v1` ([hash-spec-v1.ts](../../packages/authoring-kit/src/hash-spec-v1.ts)) · `@oa-sdk/authoring-kit/pins` ([pins.ts](../../packages/authoring-kit/src/pins.ts)):
   - **`sections[].hash` (`RapidHash V3`, seed `0n`, 64-bit → `rh3:<16-hex>`)**: `md-meta` 개별 마크다운 섹션 변경 탐지(`diffSectionHashes`).
   - **`doc_seal` & L1 파일 전송 검증 (`BLAKE3`, unkeyed 256-bit → `b3:<64-hex>`)**: `@spec-platform/md-meta-core` `sealAuthoringIntegrity()` 프레임과 비트 단위 동치이며, DAG 최종 산출물(`transferSeals`, `sectionHashesByFile`) 및 L1 핀 매니페스트(`verifyArtifactTransferSeals`) 무결성을 검증합니다.
   - **업스트림 읽기 전용 핀 호환성**: 외부 읽기 전용 매니페스트(`novel-engine-ts` `registry.json` 13종, `google-tools` `pin.json` 84/84)는 원천 `sha256` 검증을 유지하면서 로컬 BLAKE3 `transferSeal`을 함께 생성·검증합니다.
