# 오케스트레이션 운영 테스트 핸드오프 & 분할 태스크 원장

다른 에이전트나 엔지니어가 추가 운영 테스트와 **Mastra `AgentController` + ACP v2 + MCP 2026-07-28** 후속 구현을 충돌 없이 병렬로 이어서 수행할 수 있도록 **현재 검증 기준선, 발견된 운영 함정, 불변식 가드레일, 원자적 분할 태스크(T-01 ~ T-12)**를 정리한 핸드오프 정본입니다.

- 공식 역할별 가이드(SSOT):
  - [시스템 아키텍처 & 의존성](../guides/orchestration-architecture.md)
  - [서버 기동 & 운영 가이드](../guides/orchestration-server-operations.md)
  - [에이전트 운영 가이드](../guides/orchestration-agent-operations.md)
  - [평가 하네스 & 벤치마크](../guides/orchestration-eval-benchmarks.md)
  - [Mastra + ACP v2 + MCP + `md-meta` 개념 정본](../guides/orchestration-mastra-acp-md-meta.md)
- 원클릭 운영 스모크 하네스: [scripts/ops-smoke.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/scripts/ops-smoke.ts) (`pnpm run ops:smoke`, `pnpm run ops:smoke:live`)

---

## 1. 현재 검증 완료 기준선 (2026-12-10 실측 스냅샷)

| 검증 스위트 | 실행 커맨드 | 실측 결과 |
| :--- | :--- | :--- |
| **L1 `@oa-sdk/authoring-kit`** | `pnpm --filter @oa-sdk/authoring-kit build && pnpm --filter @oa-sdk/authoring-kit run tsp:check && pnpm --filter @oa-sdk/authoring-kit typecheck && pnpm --filter @oa-sdk/authoring-kit test` | **5 스위트 / 34 테스트 PASS** (0 `.tsp` 드리프트) |
| **L1 Rust `spec-vault-rs`** | `cargo test --manifest-path crates/spec-vault-rs/Cargo.toml` | **6 테스트 PASS** (0.05s) |
| **L2 `spec-ops-agent-evals` 오프라인 회귀** | `cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run typecheck && pnpm run test` | **7 스위트 / 38 테스트 PASS** (Zero-LangChain·`agent-delegate`·경계 가드 포함) |
| **라이브 멀티서버 + Rust + 음성 장애 스모크** | `cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run ops:smoke` | **7/7 PASS** (`OP-1.1`~`OP-4.1`: Studio+Vault 이중 기동, 4도메인, 핀 검증, SSRF 400, 미등록 워크스페이스 400, Vault 미인증 401, 1바이트 변조 탐지, `.tsp` Breaking 차단, TS→Rust `axum` push, CAS 409 충돌 차단, `zstd` pack/unpack, Rust STDIO MCP `vault_scan`, 음성 `meta check`) |
| **라이브 OpenAI `/v1/responses` + Langfuse Cloud** | `cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run ops:smoke:live` | **`OP-5.1` PASS** (`gpt-6-luna`, `cost-first`, 17.8s, 4-게이트 PASS, HITL `suspend→completed`, Langfuse `VERIFIED` trace `c01704bd..`, `scores=4`) |
| **저장소 문서 · API 정합성 게이트** | `pnpm run check:docs && pnpm run check:api-index` | **464 Markdown + 24 OAS OK**, **30개 패키지 API 인덱스 100% 정합** |

---

## 2. 라이브 운영 테스트에서 발견·조치한 실전 함정 (반드시 숙지)

다음 에이전트가 같은 문제를 다시 겪지 않도록 이번 라이브 운영 테스트에서 실측 발견한 5가지를 기록합니다.

1. **개발 머신 포트 `8788` 점유 충돌**: 로컬 환경에서 타 프로세스가 `localhost:8788`을 점유 중일 수 있으며, Studio 서버와 Spec Vault 서버의 기본 포트도 모두 `8788`입니다. 기동 전 `lsof -iTCP:8788,8789 -sTCP:LISTEN`으로 확인하고, 자동 테스트는 반드시 `port: 0`(임시 포트)을 사용합니다.
2. **Spec Vault `/v1/vault/health` 인증 요구**: `--auth-env VAULT_TOKEN` 설정 시 TS([remote.ts](../../packages/authoring-kit/src/vault/remote.ts))와 Rust([server.rs](../../crates/spec-vault-rs/src/server.rs)) 모두 `/v1/vault/health` 포함 전 엔드포인트에 `Authorization: Bearer $VAULT_TOKEN`을 요구합니다(미첨부 시 HTTP `401`).
3. **Node 동일 프로세스 내 `execFileSync` 데드락**: 테스트/스크립트 프로세스 내부에 띄운 HTTP 서버를 자식 CLI가 호출할 때 `execFileSync`를 쓰면 부모 이벤트 루프가 멈춰 15초 타임아웃(`deferred-offline`)이 발생합니다. 반드시 비동기 `execFileAsync`(`promisify(execFile)`)를 사용합니다.
4. **Rust `spec-vault unpack` 사전 초기화 필수**: `spec-vault unpack --workspace <dir> --input backup.svpack.zst`는 대상 디렉터리에 `.spec-vault`가 초기화되어 있어야 하므로 `spec-vault init --workspace <dir>`를 선행합니다.
5. **Studio HTTP 오류 코드 정규화 완료**: 미등록 워크스페이스(`Unknown workspace ...`) 요청이 기존 `500` 대신 `400`을, 미존재 `runId`가 `404`를 반환하도록 [studio-server.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-server.ts)를 수정했습니다.

---

## 3. 후속 작업 시 절대 깨면 안 되는 불변식 (Guardrails)

- **L1 의존성 경계**: `@oa-sdk/authoring-kit`은 `@oa-sdk/codegen` + `zod`만 런타임 의존(LLM/Mastra/LangChain 금지, `./vault-edge`는 `node:*`·`Buffer` 0개).
- **L2 프로덕션 Zero-LangChain 경계**: 프로덕션 11개 모듈(`aisdk-runner`, `authoring-eval-core`, `mastra-runner`, `procedure-dag-compiler`, `prompt-architecture`, `recipe-studio`, `slot-filler-workflow`, `studio-server`, `studio-ui`, `studio-workflows`, `workspace-registry`)에 `@langchain/*` 임포트 및 `../../spec-ops/src/model-routing` 우회 임포트 금지([studio-pipeline.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/studio-pipeline.test.ts)가 자동 차단).
- **실행 완료 ≠ 검증 통과**: `executeAgentDelegationTransport` 및 모든 DAG 위임 단계는 `completed && validationPassed && (foregroundState === undefined || foregroundState === 'idle')`를 강제.
- **`md-meta` 정적/동적 분리**: 실시간 ACP v2 세션 상태(`idle/running/requires_action`), `messageId`/`toolCallId` upsert, Signal 큐는 절대 `md-meta` 파일에 저장하지 않음.
- **작업 종료 전 필수 게이트**:
  ```bash
  pnpm --filter @oa-sdk/authoring-kit build && pnpm --filter @oa-sdk/authoring-kit run tsp:check && pnpm --filter @oa-sdk/authoring-kit test
  cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run typecheck && pnpm run test && pnpm run ops:smoke
  cd /Users/junwoobang/workflow/oa-sdk && pnpm run check:docs && pnpm run check:api-index
  ```

---

## 4. 분할 태스크 로드맵 (Track A ~ Track D · 병렬 착수 가능 단위)

각 태스크는 **독립 에이전트 1회 세션**으로 완결할 수 있게 소유 파일과 완료 기준을 분리했습니다.

### 의존성 그래프

```mermaid
flowchart LR
    subgraph TA["Track A: 라이브 운영 · 외부 엔진 테스트"]
        T01["T-01: 4도메인 Studio 라이브 작성/슬롯 E2E"]
        T02["T-02: DAG + SpecVault draft/main 원격 E2E"]
        T03["T-03: 4대 트랜스포트 외부 엔진 라이브 E2E"]
    end

    subgraph TB["Track B: Vault · Rust · Edge 운영 테스트"]
        T04["T-04: TS↔Rust 다중 클라이언트 CAS 스트레스"]
        T05["T-05: Cloudflare DO+R2 vault-edge 로컬 E2E"]
    end

    subgraph TC["Track C: Mastra AgentController + MCP + ACP v2"]
        T06["T-06: agent-catalog md-meta → Mastra AgentController 로더"]
        T07["T-07: Mastra MCP 2026-07-28 서버 공개"]
        T08["T-08: ACP v2 Server Adapter 격리 구현"]
        T09["T-09: @mastra/acp 외부 Agent 위임 브리지"]
        T06 --> T07
        T06 --> T08
        T06 --> T09
    end

    subgraph TD["Track D: 운영 견고화 · CI"]
        T10["T-10: Mastra 영속 Storage 전환 (재기동 복구)"]
        T11["T-11: 대형 오케스트레이션 파일 모듈 분할"]
        T12["T-12: 통합 CI 운영 게이트 스크립트"]
    end
```

---

### Track A — 라이브 LLM · Studio · 외부 엔진 운영 테스트

#### `T-01`: 4개 도메인 워크스페이스 라이브 Studio 작성 · 슬롯 필링 E2E
- **목표**: `spec-ops`, `evidence-flow-graph`, `character-bible`, `agent-catalog` 4개 도메인 각각에 대해 라이브 OpenAI `/v1/responses`(`cost-first`)로 자유 프롬프트 작성(`/api/studio/author/stream`) 또는 단일 단계 슬롯 필링(`/api/studio/stages/fill/stream`) → 5-게이트 통과 → HITL `resume(commitToTarget: false)` 실측 검증.
- **선행 조건**: 없음 (독립 착수 가능, `OPENAI_API_KEY` 필요)
- **소유 범위**: `examples/authoring-oa-sdk/spec-ops-agent-evals/scripts/ops-smoke.ts` (또는 `scripts/ops-live-domains.ts`)
- **검증 커맨드**: `cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run ops:smoke:live`
- **완료 기준**: 4개 도메인 모두 1~2 시도 내 `passedAllGates: true` + `commitToTarget: false`로 원본 워킹트리 오염 0건 + Langfuse `traceId` 검증.

#### `T-02`: 멀티스테이지 DAG + `SpecVault` (`draft/<runId>` → `main`) 원격 동기화 라이브 테스트
- **목표**: `ProcedureDagRuntime`에 `SpecVaultManager`(`push-on-commit` → 라이브 TS 또는 Rust HTTP Vault 서버)를 연결해 HITL `suspend` 시 `draft/<runId>` 원격 푸시, 반려 후 `vault gc --apply` 회수, 승인 시 `main` 2-부모 병합 커밋(`runId` + `langfuseTraceId` + `irDigest`) 및 `vault diff`/`vault verify`를 라이브 E2E로 검증.
- **선행 조건**: 없음 (독립 착수 가능)
- **소유 범위**: `examples/authoring-oa-sdk/spec-ops-agent-evals/tests/character-bible-ops.test.ts` 또는 신규 `scripts/ops-vault-dag-e2e.ts`
- **완료 기준**: 원격 HTTP 서버에 `heads/draft/<runId>` 생성 확인 → 승인 후 `heads/main` 2-부모 병합 커밋과 원격 `verify` 0 이슈 통과.

#### `T-03`: 외부 엔진 4대 트랜스포트 라이브 운영 테스트 (`novel-engine-ts` · `google-tools` · `meeting-cli`)
- **목표**: 참조 청사진 3종([meeting-hitl-ledger.procedure.json](../../examples/authoring-oa-sdk/spec-ops-agent-evals/blueprints/meeting-hitl-ledger.procedure.json), [video-projection-workbench.procedure.json](../../examples/authoring-oa-sdk/spec-ops-agent-evals/blueprints/video-projection-workbench.procedure.json), [novel-episode-handoff.procedure.json](../../examples/authoring-oa-sdk/spec-ops-agent-evals/blueprints/novel-episode-handoff.procedure.json))을 라이브 `ProcedureDagRuntime`으로 실행하고, `meeting-cli dashboard` 루프백 SSE → `/api/studio/meeting-events/proxy` 실중계 및 `novel-engine-ts/`·`google-tools/` `git status` 무오염(Zero Root Pollution) 확인.
- **선행 조건**: 로컬 `NOVEL_ENGINE_ROOT` · `GOOGLE_TOOLS_ROOT` 번들 빌드 완료
- **소유 범위**: `examples/authoring-oa-sdk/spec-ops-agent-evals/scripts/ops-external-transports.ts`
- **완료 기준**: 3종 청사진 모두 격리 `artifacts/runs/<runId>/`에서만 산출물 생성, `transferSeals`/`sectionHashesByFile` 봉인 산출, 외부 저장소 `git status --porcelain` 변화 0건.

---

### Track B — Spec Vault · Rust Data-Plane · Edge 운영 테스트

#### `T-04`: TS ↔ Rust `axum` 다중 동시 클라이언트 CAS 409 스트레스 & 오프라인 복구 테스트
- **목표**: 동시 5개 클라이언트(TS 3 + Rust 2)가 동일 Rust `spec-vault serve`의 `heads/main`에 경쟁 푸시할 때 정확히 1건만 성공하고 나머지가 HTTP `409 CAS_MISMATCH`로 fail-closed 방어되는지, 그리고 서버 재기동 후 `deferred-offline` 커밋이 `vault sync`로 무손실 수렴하는지 실측 검증.
- **선행 조건**: 없음 (독립 착수 가능)
- **소유 범위**: `packages/authoring-kit/test/vault-rust-interop.test.ts` 또는 `crates/spec-vault-rs/tests/`
- **완료 기준**: 경쟁 푸시 데이터 손실 0건, 재기동 후 `vault verify` 양측 `ok: true`, `.svpack.zst` 백업 복원 후 `treeDigest` 비트 일치.

#### `T-05`: Cloudflare Durable Objects + R2 (`@oa-sdk/authoring-kit/vault-edge`) 로컬 Miniflare/Wrangler 스모크
- **목표**: `./vault-edge` 번들이 실제 Cloudflare Workers 런타임(Node compat 미활성화, 제로 `node:*` · 제로 `Buffer`)에서 `createCloudflareVaultWorker`로 기동되어 `GET /v1/vault/health`, `PUT /v1/vault/objects/:digest`, `POST /v1/vault/refs/:name` CAS 409, DO 90-바인드 청킹을 통과하는지 검증.
- **선행 조건**: 없음 (독립 착수 가능)
- **소유 범위**: `packages/authoring-kit/test/` (또는 별도 edge 스모크 픽스처)
- **완료 기준**: 실제 Workers/Miniflare 런타임에서 Node polyfill 없이 전체 `spec-vault-sync/v1` 핸드셰이크 통과.

---

### Track C — Mastra `AgentController` + MCP 2026-07-28 + ACP v2 구현

#### `T-06`: `agent-catalog` `md-meta` → Mastra `Agent` · `Workspace/Skills` · `AgentController` 동적 로더
- **목표**: `spec-platform meta query --json`으로 `agent-catalog/docs/`의 `agent-profile`, `skill-spec`, `workflow-contract`, `service-exposure` 레코드를 읽어 `@mastra/core/agent` + `@mastra/core/workspace`(`LocalFilesystem`/`WorkspaceSkills`) + `@mastra/core/agent-controller`(`AgentController`, `PermissionPolicy`) 인스턴스를 동적 생성하고 `AgentDelegationBridge`(`protocol: 'mastra-local'`)를 구현.
- **선행 조건**: 없음 (Track C 진입점)
- **소유 범위**: `examples/authoring-oa-sdk/spec-ops-agent-evals/src/agent-catalog-loader.ts` (신규) + 단위/통합 테스트
- **완료 기준**: `AGENT-ARCHITECTURE-REVIEWER`를 하드코딩 없이 `md-meta`에서 로드해 `read-only` 정책·`instructionsProse` 바인딩·`architecture-review.procedure.json` 위임 실행 및 `review-result.schema.json` 검증 통과.

#### `T-07`: Mastra 내장 MCP 2026-07-28 서버 공개 (`list_agents` · `get_agent` · `call_agent` · Featured Workflow)
- **목표**: `T-06`에서 로드한 `service-exposure`(`EXP-*`, `mcpEnabled: true`) 레코드를 기반으로 `@mastra/core/mcp`(`MCPServerBase`, Streamable HTTP + STDIO)를 구성해 외부 클라이언트가 `AGENT-ARCHITECTURE-REVIEWER`와 `WF-ARCHITECTURE-REVIEW`(`run_architecture_review`)를 발견·직접 호출하도록 연결.
- **선행 조건**: `T-06`
- **소유 범위**: `examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-mcp-gateway.ts` (신규) + 테스트
- **완료 기준**: STDIO 및 Streamable HTTP 클라이언트로 `list_agents` / `get_agent` / `run_architecture_review` 호출 성공 및 스키마 검증 통과.

#### `T-08`: 범용 ACP v2 Server Adapter 격리 구현 (Protocol / Session / Event / Replay / Permission Bridge)
- **목표**: `@mastra/core/agent-controller` + `@mastra/core/signals` 위에서 ACP v2 Preview JSON-RPC 2.0(STDIO) 어댑터를 별도 격리 모듈로 구현(`initialize`, `session/new`, `session/resume`, `session/prompt`, `session/cancel`, `session/close`, `session/update`, `session/request_permission`).
- **선행 조건**: `T-06`
- **소유 범위**: 신규 격리 패키지 또는 `src/acp-v2-adapter/` (`protocol-handler`, `session-mapper`, `event-mapper`, `entity-replay-manager`, `permission-bridge`)
- **완료 기준**: 4대 의미 불변식(입력 수락 ≠ 메시지 삽입 완료, 취소 수신 ≠ 실행 종료, Thread 복원 ≠ 활성 Run 복원, 완료 ≠ 검증 통과)을 각각 단위·프로토콜 테스트로 증명.

#### `T-09`: 외부 ACP Agent 위임 브리지 (`@mastra/acp` → `AgentDelegationBridge`)
- **목표**: `@mastra/acp`의 `AcpAgent`를 `AgentDelegationBridge`(`protocol: 'acp-v2'`)로 감싸 Mastra DAG `stageKind: "agent-delegate"`에서 외부 ACP 에이전트(모의 ACP 에이전트 서버 + 실제 외부 에이전트 선택)를 위임 실행하고 후속 검증 게이트로 완료 판정.
- **선행 조건**: `T-06` (선택적으로 `T-08`의 모의 ACP 서버 재사용 가능)
- **소유 범위**: `examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-client-bridge.ts` (신규) + 테스트
- **완료 기준**: `architecture-review.procedure.json`의 `protocol: "acp-v2"` 단계가 실제 JSON-RPC STDIO 위임을 거쳐 실행되고 `validationPassed: false`일 때 fail-closed 차단.

---

### Track D — 운영 견고화 · 구조 개선 · CI 자동화

#### `T-10`: Studio `InMemoryStore` → 영속 SQLite Storage 전환 (재기동 안전 HITL)
- **목표**: `studio-server.ts`가 프로세스 재기동 후에도 `suspended` 상태의 `runId`를 조회·`resume`할 수 있도록 영속 Mastra Storage 어댑터(SQLite) 및 `SpecVault` 자동 연결 옵션(`--vault-dir`, `--storage-path`) 추가.
- **선행 조건**: 없음 (독립 착수 가능)
- **소유 범위**: `studio-server.ts`, `studio-workflows.ts`, `procedure-dag-compiler.ts`
- **완료 기준**: Studio 서버 종료 → 재기동 → 기존 `runId`로 `POST /api/studio/procedures/runs/:runId/resume` 정상 완료 테스트 통과.

#### `T-11`: 대형 오케스트레이션 파일 모듈 분할 (선택적 리팩토링)
- **목표**: 1,500줄 이상인 `procedure-dag-compiler.ts`(2,013줄), `studio-workflows.ts`(1,668줄), `slot-filler-workflow.ts`(1,563줄)을 공개 export 시그니처를 100% 보존하면서 책임별 내부 모듈(`dag-stage-executors.ts`, `dag-runtime.ts`, `author-workflow.ts`, `recipe-workflow.ts`)로 분할.
- **선행 조건**: Track C 변경과 파일 충돌을 피하기 위해 단독 브랜치/세션에서 수행 권장
- **소유 범위**: `examples/authoring-oa-sdk/spec-ops-agent-evals/src/`
- **완료 기준**: 기존 38개 테스트 + `ops:smoke` 무수정 100% 통과, `studio-pipeline.test.ts` Zero-LangChain 가드 통과.

#### `T-12`: 통합 CI 운영 게이트 스크립트 (`oa-authoring` + `spec-ops-agent-evals` + `spec-vault-rs`)
- **목표**: 단일 셸/TS 명령으로 L1 TS(`tsp:check` + `test`) + L1 Rust(`cargo test`) + L2 오프라인 회귀(`test` + `ops:smoke`) + 저장소 게이트(`check:docs` + `check:api-index`) + 4개 도메인(`spec-ops`, `evidence-flow-graph`, `character-bible`, `agent-catalog`)의 `tsp check`/`guide check`/`blueprint validate`/`pins verify`/`meta check --strict`를 일괄 실행하는 CI 엔트리포인트 구성.
- **선행 조건**: 없음 (독립 착수 가능)
- **소유 범위**: `scripts/` 또는 `examples/authoring-oa-sdk/spec-ops-agent-evals/scripts/ci-ops-gate.ts`
- **완료 기준**: 단일 커맨드 0-exit 통과 및 의도적 드리프트/변조 주입 시 즉시 비-0 실패 확인.
