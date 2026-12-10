# 오케스트레이션 평가 하네스 & 프레임워크 실측 기준선

`spec-ops` 파이프라인(`@spec-platform/md-meta-core` + `ttsc-doc` + `oa-sdk`)을 대상으로 **6종 런타임(`direct` / `ai-sdk` / `langchain` / `langgraph` / `mastra` / 선택적 `omp`)**을 동일한 8과제·4-게이트·Langfuse Cloud 조건에서 비교·검증하는 평가 기준선 정본입니다.

- 시스템 구조 · 의존성 경계: [오케스트레이션 시스템 아키텍처](./orchestration-architecture.md)
- 에이전트 실전 운영 절차: [오케스트레이션 에이전트 운영 가이드](./orchestration-agent-operations.md)
- 평가 하네스 패키지: [spec-ops-agent-evals README](../../examples/authoring-oa-sdk/spec-ops-agent-evals/README.md) · [authoring-cases.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/authoring-cases.ts)

---

## 1. 8종 평가 케이스 (`DIVERSE_AUTHORING_CASES`)

| 케이스 ID | 카테고리 | 티어(`balanced`) | 검증 초점 |
| :--- | :--- | :--- | :--- |
| `case-01-api-spec-add` | `spec-addition` | `gpt-6-luna (none)` | Frontmatter `sectionDefaults` 상속 + `IF-009` 추가 |
| `case-02-design-doc-and-hub` | `design-and-hub` | `gpt-6.1-terra (low)` | 신규 `design/` 문서 + `README.md` 백틱 없는 허브 링크 |
| `case-03-transport-spec-backlinks` | `transport-override` | `gpt-6-luna (none)` | `protocol-transport-spec.md` `IF-010` 추가 + `## Backlinks` 경계 |
| `case-04-existing-spec-update` | `spec-modification` | `gpt-6-luna (none)` | 기존 `IF-004` SLA(`120ms`) 강화 및 시나리오 확장 |
| `case-05-deprecate-and-supersede` | `lifecycle-governance` | `gpt-6.2-sol (medium)` | `IF-002` `deprecated` 오버라이드 및 `IF-011` 대체 제정 |
| `case-06-engineering-runbook` | `engineering-layer` | `gpt-6-luna (none)` | `engineering/` 레이어 구현 세부 허용 + 허브/위키링크 연결 |
| `case-07-multi-doc-cross-ref` | `multi-file-cross-ref` | `gpt-6.2-sol (medium)` | `specs/`(`IF-012`) + `design/` + `README.md` 3파일 동시 교차 작성 |
| `case-08-dirty-doc-remediation` | `self-healing-repair` | `gpt-6-luna (none)` | 사전 주입된 3종 위반(`.tsx`/`CREATE TABLE`, 백틱, `scenarios:` 중복) 일괄 복구 |

---

## 2. 프레임워크 실측 비교 매트릭스

모두 **OpenAI API + `DIVERSE_AUTHORING_CASES` 8종 + `retries=2` + Langfuse Cloud (`https://jp.cloud.langfuse.com`)** 동일 조건 실측 기준선입니다.

| 런타임 | 구현/엔진 | 품질 정책 (`callsByModel`) | 1-Shot / 최종 | 평균 지연 (`avgMs`) | 추론 토큰 (`rtok`) | Langfuse 검증 | 권장 용도 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`direct`** | [direct-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/direct-runner.ts) + `fetch` | `tiered:balanced` (`luna:5, terra:1, sol:2`) | **8/8 (100%)** | `13,516ms` | `167` | `verified: true` (`7 obs, 63 scores`) | 오버헤드 없는 순수 OpenAI API 회귀 기준선 |
| **`ai-sdk`** | [aisdk-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/aisdk-runner.ts) (`ai@7.1.4` + `@ai-sdk/openai@4.0.133`) | `tiered:balanced` (`luna:5, terra:1, sol:2`) | **8/8 (100%)** | `12,571ms` | `172` | `verified: true` (`7 obs, 18+ scores`) | 경량 TypeScript `Output.object` 작성 + UI 스트리밍 |
| **`langchain`** | [langchain-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/langchain-runner.ts) (`RunnableSequence`) | `tiered:balanced` (`luna:5, terra:1, sol:2`) | **8/8 (100%)** | `13,581ms` | `180` | `verified: true` (`21 obs, 4 gen, 63 scores`) | LangChain `CallbackHandler` 기반 세대별 트레이스 비교 |
| **`langgraph`** | [langgraph-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/langgraph-runner.ts) (`StateGraph`) | `tiered:balanced` (`luna:5, terra:1, sol:2`) | **8/8 (100%)** | `12,621ms` | `150` | `verified: true` (`37 obs, 5 gen, 62 scores`) | 조건부 4-노드 복구 루프 · 상태 전이 추적 |
| **`langgraph`** | [langgraph-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/langgraph-runner.ts) (`StateGraph`) | `tiered:cost-first` (`luna:7, sol:1`) | **8/8 (100%)** | **`9,998ms`** | `0` | `verified: true` (`43 obs, 5 gen, 63 scores`) | 최저 지연·최저 비용 일괄 스펙 생성 비교 |
| **`mastra`** | [mastra-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-runner.ts) (`@mastra/core@1.89.0` + AI SDK v7) | `tiered:balanced` (`luna:5, terra:1, sol:2`) | **8/8 (100%)** | `13,135ms` | `0`* | `verified: true` (`7 obs, 63 scores`) | `.dountil()` 작성-검증-승격 + HITL `suspend`/`resume` |
| **`mastra`** | [mastra-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-runner.ts) (`@mastra/core@1.89.0` + AI SDK v7) | `tiered:cost-first` (`luna:7, sol:1`) | **8/8 (100%)** | `10,341ms` | `0`* | `verified: true` (`7 obs, 63 scores`) | **1순위 프로덕션 기본값** (Studio · DAG · 4대 트랜스포트) |

> \* `@mastra/core@1.89.0` `Agent.generate()`가 세부 `reasoningTokens`를 생략하는 경우를 보완하기 위해 [aisdk-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/aisdk-runner.ts) `extractAiSdkUsage`와 [langfuse-telemetry.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/langfuse-telemetry.ts) `traceGeneration()`으로 토큰 사용량과 세대 스팬을 직접 기록합니다.
>
> **레거시 `omp` (Oh-My-Pi) 참고**: [omp-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/omp-runner.ts)는 코딩용 외부 CLI(`omp -p --mode json --no-tools --no-session`) 어댑터로만 보존하며, 기본 글쓰기 파이프라인은 OpenAI `/v1/responses` + Mastra + Vercel AI SDK v7 조합을 사용합니다.

---

## 3. 비교 매트릭스 & 오프라인 회귀 실행

```bash
cd examples/authoring-oa-sdk/spec-ops-agent-evals

# 1. 오프라인 전체 회귀 (7개 스위트 / 38개 테스트: 경계 결합도·agent-delegate 가드 포함)
pnpm run typecheck && pnpm run test

# 2. 개별 프레임워크 라이브 평가
pnpm run eval:direct -- --routing tiered --quality balanced --langfuse --verify-langfuse
pnpm run eval:aisdk -- --routing tiered --quality balanced --langfuse --verify-langfuse
pnpm run eval:langchain -- --routing tiered --quality balanced --langfuse --verify-langfuse
pnpm run eval:langgraph -- --routing tiered --quality balanced --langfuse --verify-langfuse
pnpm run eval:mastra -- --routing tiered --quality balanced --langfuse --verify-langfuse
pnpm run eval:mastra:cost -- --langfuse --verify-langfuse

# 3. 일괄 매트릭스 (direct, langchain, langgraph, mastra) 또는 all(+ai-sdk)
pnpm run eval:matrix -- --routing tiered --quality balanced --langfuse --verify-langfuse
node --import tsx src/cli.ts --framework all --routing tiered --quality balanced --langfuse --verify-langfuse
```

### 오프라인 테스트 스위트 구성 (`tests/`)

| 스위트 파일 | 검증 대상 |
| :--- | :--- |
| [eval-harness.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/eval-harness.test.ts) | 6종 런타임(Direct/AI SDK/LangChain/LangGraph/Mastra/`omp`) 8과제 모의 실행·에스컬레이션·HITL |
| [studio-pipeline.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/studio-pipeline.test.ts) | Studio `authorDocument` / `createRecipe` / SSE 스트리밍 / `/api/studio/workspaces` / **Zero-LangChain·경계 결합도 가드** |
| [evidence-flow-missing-links.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/evidence-flow-missing-links.test.ts) | 2계층 미싱링크 음성 매트릭스 7종 |
| [procedure-slot-filling.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/procedure-slot-filling.test.ts) | 청사진 스키마·`OpenSlotScanner`·Axis A·수동/AI 슬롯 필링 |
| [procedure-dag-and-prompts.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/procedure-dag-and-prompts.test.ts) | 공유 프롬프트 팩·`CachedCliMetaPlatformAdapter`·다이아몬드 Mastra DAG |
| [orchestration-integration.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/orchestration-integration.test.ts) | 4대 트랜스포트·`CONF_NAMESPACE_COLLISION`·Zero Root Pollution·`hash-spec/v1`·핀 검증 |
| [character-bible-ops.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/character-bible-ops.test.ts) | 단일 `.tsp` SSOT·지연 고립 노드·캐시 무효화·`SpecVaultManager` HITL draft/main 원격 동기화 |
