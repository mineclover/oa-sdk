# Spec-Ops Agent Evals & Studio Orchestration Runtime

OpenAI GPT-6 (`/v1/responses`) + **Mastra** + **Vercel AI SDK v7** 프로덕션 오케스트레이션·Studio 런타임과, **Direct · LangChain · LangGraph · `omp` · Langfuse Cloud** 비교 평가 하네스를 제공하는 독립 실행 패키지입니다.

- **역할별 공식 운영 가이드 (SSOT)**:
  - [오케스트레이션 시스템 아키텍처 & 의존성](../../../docs/guides/orchestration-architecture.md)
  - [오케스트레이션 서버 기동 & 운영 가이드](../../../docs/guides/orchestration-server-operations.md)
  - [오케스트레이션 에이전트 운영 가이드](../../../docs/guides/orchestration-agent-operations.md)
  - [오케스트레이션 평가 하네스 & 벤치마크](../../../docs/guides/orchestration-eval-benchmarks.md)
- **로컬 허브 & 규격**: [ORCHESTRATION.md](./ORCHESTRATION.md) · [PROCEDURE-BLUEPRINT-SPEC.md](../PROCEDURE-BLUEPRINT-SPEC.md) · [LIFECYCLE-ARCHITECTURE.md](../LIFECYCLE-ARCHITECTURE.md) · [`@oa-sdk/authoring-kit`](../../../packages/authoring-kit/README.md)

## 모듈 구성 (프로덕션 경로 vs 비교 Eval 경계)

### 1. 프로덕션 오케스트레이션 · Studio (Zero `@langchain/*` · OpenAI `/v1/responses`)
- [authoring-eval-core.ts](./src/authoring-eval-core.ts): 프레임워크 중립 Zod 출력 계약, `ModelMessage` 프롬프트 빌더, 케이스 필터, 라우팅 계획, 리포트 집계 코어
- [workspace-registry.ts](./src/workspace-registry.ts): `spec-ops` · `evidence-flow-graph` · `character-bible` 및 커스텀 `workspaceDirs` 동적 도메인 레지스트리
- [studio-ui.ts](./src/studio-ui.ts) · [studio-server.ts](./src/studio-server.ts): Zero-Build HTML 콘솔 뷰와 AI SDK v7 `createUIMessageStream` HTTP/SSE 서버(`/api/studio/*`, `/api/studio/workspaces`, `/api/studio/pins`, `/api/studio/meeting-events/proxy`)
- [studio-workflows.ts](./src/studio-workflows.ts) · [slot-filler-workflow.ts](./src/slot-filler-workflow.ts) · [recipe-studio.ts](./src/recipe-studio.ts): `authorDocument`, `createRecipe`, 단일 단계 슬롯 필링(`.dountil()` + HITL `suspend`/`resume`)
- [procedure-dag-compiler.ts](./src/procedure-dag-compiler.ts): Kahn 위상 정렬 Mastra Multi-Stage DAG(`.then`/`.parallel`/`.branch`) + 4대 트랜스포트 + `hash-spec/v1` 봉인 + `SpecVaultManager`(`draft/<runId>` → `main`) 연동
- [aisdk-runner.ts](./src/aisdk-runner.ts) · [mastra-runner.ts](./src/mastra-runner.ts): `@ai-sdk/openai` `provider.responses()` 기반 프로덕션 러너
- L1 `@oa-sdk/authoring-kit` 직결 심: [model-routing.ts](./src/model-routing.ts), [procedure-blueprint.ts](./src/procedure-blueprint.ts), [prompt-pack.ts](./src/prompt-pack.ts), [transport-executors.ts](./src/transport-executors.ts), [hash-spec-v1.ts](./src/hash-spec-v1.ts), [contract-pin-verifier.ts](./src/contract-pin-verifier.ts)

### 2. 프레임워크 비교 Eval · 관측 계층
- [cli.ts](./src/cli.ts) · [orchestration.ts](./src/orchestration.ts) · [authoring-cases.ts](./src/authoring-cases.ts): 6종 런타임 통합 CLI 및 8종 평가 케이스
- [shared-llm.ts](./src/shared-llm.ts) · [direct-runner.ts](./src/direct-runner.ts) · [langchain-runner.ts](./src/langchain-runner.ts) · [langgraph-runner.ts](./src/langgraph-runner.ts) · [omp-runner.ts](./src/omp-runner.ts): 비교 평가 러너
- [env-loader.ts](./src/env-loader.ts) · [langfuse-telemetry.ts](./src/langfuse-telemetry.ts): 시크릿 비노출 `.env` 로더 및 Langfuse Cloud OTel / 9종 v3 스코어 검증기

## 빠른 실행

```bash
# 0. oa-sdk 루트에서 @oa-sdk/authoring-kit 선행 빌드
pnpm --filter @oa-sdk/authoring-kit build

cd examples/authoring-oa-sdk/spec-ops-agent-evals
pnpm install

# 오프라인 단위/통합 테스트 (7개 스위트 / 38개 테스트, 경계 결합도·agent-delegate 가드 포함)
pnpm run typecheck && pnpm run test

# Studio 서버 기동 (http://127.0.0.1:8788 — Spec Vault 서버 병행 시 Vault는 --port 8789)
pnpm run studio:serve -- --port 8788

# Mastra cost-first 및 비교 매트릭스 실행 (상세 플래그는 docs/guides/orchestration-eval-benchmarks.md 참고)
pnpm run eval:mastra:cost -- --langfuse --verify-langfuse
pnpm run eval:matrix -- --routing tiered --quality balanced --langfuse --verify-langfuse
```
