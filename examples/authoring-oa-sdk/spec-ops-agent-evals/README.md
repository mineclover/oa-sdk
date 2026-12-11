# Spec-Ops Agent Evals & Studio Orchestration Runtime

OpenAI GPT-6 (`/v1/responses`) + **Mastra** + **Vercel AI SDK v7** 프로덕션 오케스트레이션·Studio 런타임과, **Direct · LangChain · LangGraph · `omp` · Langfuse Cloud** 비교 평가 하네스를 제공하는 독립 실행 패키지입니다.

- **역할별 공식 운영 가이드 (SSOT)**:
  - [오케스트레이션 시스템 아키텍처 & 의존성](../../../docs/guides/orchestration-architecture.md)
  - [오케스트레이션 서버 기동 & 운영 가이드](../../../docs/guides/orchestration-server-operations.md)
  - [오케스트레이션 에이전트 운영 가이드](../../../docs/guides/orchestration-agent-operations.md)
  - [오케스트레이션 평가 하네스 & 벤치마크](../../../docs/guides/orchestration-eval-benchmarks.md)
  - [Mastra + ACP v2 + MCP + `md-meta` 개념 정본](../../../docs/guides/orchestration-mastra-acp-md-meta.md)
  - [멀티서피스 인증 & 조합형 게이트웨이 가이드](../../../docs/guides/orchestration-auth-and-gateway.md)
- **로컬 허브 & 규격**: [ORCHESTRATION.md](./ORCHESTRATION.md) · [PROCEDURE-BLUEPRINT-SPEC.md](../PROCEDURE-BLUEPRINT-SPEC.md) · [LIFECYCLE-ARCHITECTURE.md](../LIFECYCLE-ARCHITECTURE.md) · [`@oa-sdk/authoring-kit`](../../../packages/authoring-kit/README.md)

## 모듈 구성 (프로덕션 경로 vs 비교 Eval 경계)

### 1. 프로덕션 오케스트레이션 · Studio (Zero `@langchain/*` · OpenAI `/v1/responses`)
- [authoring-eval-core.ts](./src/authoring-eval-core.ts): 프레임워크 중립 Zod 출력 계약, `ModelMessage` 프롬프트 빌더, 케이스 필터, 라우팅 계획, 리포트 집계 코어
- [workspace-registry.ts](./src/workspace-registry.ts): `spec-ops` · `evidence-flow-graph` · `character-bible` · `agent-catalog` 및 커스텀 `workspaceDirs` 동적 도메인 레지스트리
- [studio-ui.ts](./src/studio-ui.ts) · [studio-server.ts](./src/studio-server.ts): Zero-Build HTML 콘솔 뷰(실시간 SSE/`data-procedure` 로그, 스트림 중지, 멀티 스테이지 HITL, SQLite Run 복구, Agent Catalog/DAG 패널, `sessionStorage` Bearer 인증 입력)와 AI SDK v7 `createUIMessageStream` HTTP/SSE 서버(`/api/studio/*`, `AuthEngine` + `allowWorkspaces` 격리)
- [studio-storage.ts](./src/studio-storage.ts): Two-Store Locking 영속 SQLite 스토리지(`@mastra/libsql` `LibSQLStore` + Node `node:sqlite` 동반 DB)
- [auth.ts](./src/auth.ts) · [unified-gateway-server.ts](./src/unified-gateway-server.ts): `@oa-sdk/authoring-kit/auth` 직결 심 및 단일 fail-closed 조합형 멀티서피스 게이트웨이(`/api/studio/*`, `/mcp`, `/v1/vault/*`, `/v1/fs/*`, `/v1/cli/*`, `/_gateway/whoami`)
- [agent-catalog-loader.ts](./src/agent-catalog-loader.ts) · [mastra-mcp-gateway.ts](./src/mastra-mcp-gateway.ts) · [mastra-mcp-cli.ts](./src/mastra-mcp-cli.ts): `md-meta` `agent-catalog` 동적 로더, `AgentController` 정책 격리 런타임, MCP `2026-07-28`(`mcpVersion: 2`) Streamable HTTP / STDIO 게이트웨이(`AuthEngine` 도구/리소스 필터링 · `_meta.authorization` 스트리핑 · 제로 카피 `createFetchHandler()`)
- [acp-v2-adapter/index.ts](./src/acp-v2-adapter/index.ts) · [acp-client-bridge.ts](./src/acp-client-bridge.ts): ACP v2 JSON-RPC 2.0 STDIO 서버 어댑터(4대 의미 불변식 · 호출자 인증 · 세션 소유자 격리 · `maxWorkspacePolicy` 상한) 및 `@mastra/acp` 외부 에이전트 위임 브리지(자격증명 전달)
- [studio-workflows.ts](./src/studio-workflows.ts) · [slot-filler-workflow.ts](./src/slot-filler-workflow.ts) · [recipe-studio.ts](./src/recipe-studio.ts): `authorDocument`, `createRecipe`, 단일 단계 슬롯 필링(`.dountil()` + HITL `suspend`/`resume`, 내부 분할 모듈 `author-workflow.ts` · `recipe-workflow.ts` · `slot-fill-*.ts`)
- [procedure-dag-compiler.ts](./src/procedure-dag-compiler.ts): Kahn 위상 정렬 Mastra Multi-Stage DAG(`.then`/`.parallel`/`.branch`, 내부 분할 모듈 `dag-schemas.ts` · `dag-stage-executors.ts` · `dag-runtime.ts`) + 4대 트랜스포트 + `hash-spec/v1` 봉인 + `SpecVaultManager`(`draft/<runId>` → `main`) 연동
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

# 오프라인 단위/통합/풀스택 테스트 (13개 스위트 / 70개 오프라인 테스트, 멀티서피스 인증·게이트웨이·ACP/MCP·재기동 HITL 포함)
pnpm run typecheck && pnpm run test

# 운영 스모크 & 다중 외부 ACP 호환성 매트릭스
pnpm run ops:smoke
pnpm run ops:acp:matrix

# 통합 멀티서피스 인증 게이트웨이 (fail-closed, Studio/MCP/Vault/FS/CLI 단일 포트 마운트)
OA_AUTH_SECRET="dev-secret-32bytes" pnpm run gateway:serve -- --port 8795 --auth-secret-env OA_AUTH_SECRET --fs-root ../spec-ops --vault-dir ../spec-ops/.spec-vault

# Studio / MCP 2026-07-28 / ACP v2 서버 기동 (--help로 전체 플래그 확인, --auth-env/--auth-secret-env/--auth-policy 지원)
pnpm run studio:serve -- --port 8788 --storage-path .studio/studio.db --vault-dir ../agent-catalog
pnpm run mcp:serve:http -- --port 8790
pnpm run acp:serve -- --agent-id AGENT-ARCHITECTURE-REVIEWER

# Mastra cost-first 및 비교 매트릭스 실행 (상세 플래그는 docs/guides/orchestration-eval-benchmarks.md 참고)
pnpm run eval:mastra:cost -- --langfuse --verify-langfuse
pnpm run eval:matrix -- --routing tiered --quality balanced --langfuse --verify-langfuse
```
