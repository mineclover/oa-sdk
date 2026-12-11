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

## 1. 현재 검증 완료 기준선 (2026-12-10 Round 2 + Round 3 `S7`/`S8` + Gate 2 보완 완료 스냅샷)

| 검증 스위트 | 실행 커맨드 | 실측 결과 |
| :--- | :--- | :--- |
| **통합 CI 운영 게이트 (`T-12`)** | `pnpm run ci:ops-gate` | **31/31 ALL PASS** (L1 TS 7/40, Rust 8/8, 4도메인+업스트림 핀, L2 회귀 12/64 + `ops:smoke` 7/7, `check:docs` 465+24, `check:api-index` 30p, 음성 1-byte 드리프트/변조 4/4 차단) |
| **L1 `@oa-sdk/authoring-kit`** | `pnpm --filter @oa-sdk/authoring-kit build && pnpm --filter @oa-sdk/authoring-kit run tsp:check && pnpm --filter @oa-sdk/authoring-kit typecheck && pnpm --filter @oa-sdk/authoring-kit test` | **7 스위트 / 40 테스트 PASS** (`T-04` TS↔Rust CAS 스트레스 · `T-05` Cloudflare `vault-edge` Workers 포함, 0 `.tsp` 드리프트) |
| **L1 Rust `spec-vault-rs`** | `cargo test --manifest-path crates/spec-vault-rs/Cargo.toml` | **8 테스트 PASS** (`concurrent_cas_stress` 포함) |
| **L2 `spec-ops-agent-evals` 오프라인 회귀** | `cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run typecheck && pnpm run test` | **12 스위트 / 66 PASS (+3 opt-in skipped)** (`T-06` `AgentController` 로더 · `T-07` MCP 2026-07-28 + `mastra-mcp-cli` · `T-08` ACP v2 Server Adapter + 취소/종료 회귀 · `T-09` `@mastra/acp` 브리지 + 재시도 복원력 · `T-10` Two-Store SQLite 재기동 HITL + 409 충돌 회귀 · `S7` Full-Stack E2E · `T-11` 모듈 분할 및 33-모듈 정적 가드 포함) |
| **다중 ACP 에이전트 매트릭스 & Edge Worker** | `pnpm --dir examples/authoring-oa-sdk/spec-ops-agent-evals run ops:acp:matrix` · `pnpm --dir examples/authoring-oa-sdk/vault-edge-worker run verify:local` | **`ops:acp:matrix` 5/5 PASS** (내장 3모드 + `OpenCode@2.3.2` + `gemini-cli@0.70.0`), **`vault-edge-worker` 로컬 `workerd` DO SQLite + R2 `push→409→pull` E2E PASS** |
| **라이브 멀티서버 + Vault DAG + 외부 4대 트랜스포트** | `cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run ops:smoke && pnpm run ops:vault:dag && pnpm run ops:transports` | **`ops:smoke` 7/7 PASS**, **`ops:vault:dag` 5/5 PASS** (Rust `draft/<runId>` → `gc --apply` → 2-부모 `main` 병합 + Langfuse `scores=18`), **`ops:transports` 6/6 PASS** (0 SKIP, Zero Root Pollution) |
| **라이브 OpenAI `/v1/responses` + 외부 ACP CLI + Langfuse Cloud** | `pnpm run ops:smoke:live`, `OA_RUN_LIVE_FULLSTACK=1`, `OA_RUN_EXTERNAL_ACP=1 OA_EXTERNAL_ACP_CMD=opencode` | **`OP-5.1` PASS** (`gpt-6-luna`, 17.8s, Langfuse `VERIFIED`), **Full-Stack 라이브 OpenAI PASS** (`30.09s`), **외부 `opencode acp` 프로브 PASS** (`3.16s`) |
| **저장소 문서 · API 정합성 게이트** | `pnpm run check:docs && pnpm run check:api-index` | **465 Markdown + 24 OAS OK**, **30개 패키지 API 인덱스 100% 정합** |

---

## 2. 라이브 운영 테스트에서 발견·조치한 실전 함정 (반드시 숙지)

다음 에이전트가 같은 문제를 다시 겪지 않도록 이번 라이브 운영 테스트에서 실측 발견한 5가지를 기록합니다.

1. **개발 머신 포트 `8788` 점유 충돌**: 로컬 환경에서 타 프로세스가 `localhost:8788`을 점유 중일 수 있으며, Studio 서버와 Spec Vault 서버의 기본 포트도 모두 `8788`입니다. 기동 전 `lsof -iTCP:8788,8789 -sTCP:LISTEN`으로 확인하고, 자동 테스트는 반드시 `port: 0`(임시 포트)을 사용합니다.
2. **Spec Vault `/v1/vault/health` 인증 요구**: `--auth-env VAULT_TOKEN` 설정 시 TS([remote.ts](../../packages/authoring-kit/src/vault/remote.ts))와 Rust([server.rs](../../crates/spec-vault-rs/src/server.rs)) 모두 `/v1/vault/health` 포함 전 엔드포인트에 `Authorization: Bearer $VAULT_TOKEN`을 요구합니다(미첨부 시 HTTP `401`).
3. **Node 동일 프로세스 내 `execFileSync` 데드락**: 테스트/스크립트 프로세스 내부에 띄운 HTTP 서버를 자식 CLI가 호출할 때 `execFileSync`를 쓰면 부모 이벤트 루프가 멈춰 15초 타임아웃(`deferred-offline`)이 발생합니다. 반드시 비동기 `execFileAsync`(`promisify(execFile)`)를 사용합니다.
4. **Rust `spec-vault unpack` 사전 초기화 필수**: `spec-vault unpack --workspace <dir> --input backup.svpack.zst`는 대상 디렉터리에 `.spec-vault`가 초기화되어 있어야 하므로 `spec-vault init --workspace <dir>`를 선행합니다.
5. **Studio HTTP 오류 코드 정규화 완료**: 미등록 워크스페이스(`Unknown workspace ...`) 요청은 `400`, 미존재 `runId`는 `404`, 이미 완료되었거나 `suspended` 상태가 아닌 Run의 `resume` 요청은 `409 Conflict`를 반환하도록 [studio-server.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-server.ts)를 수정했습니다.

---

## 3. 후속 작업 시 절대 깨면 안 되는 불변식 (Guardrails)

- **L1 의존성 경계**: `@oa-sdk/authoring-kit`은 `@oa-sdk/codegen` + `zod`만 런타임 의존(LLM/Mastra/LangChain 금지, `./vault-edge`는 `node:*`·`Buffer` 0개).
- **L2 프로덕션 Zero-LangChain & 정적 안전 경계**: `S8`(`T-11`) 분할 모듈, `mastra-mcp-cli.ts`, `acp-v2-adapter/*`를 포함한 프로덕션 33개 모듈 전체에 `@langchain/*` 임포트 및 `../../spec-ops/src/model-routing` 우회 임포트를 금지하고, Round 2·3 신규·분할 26개 모듈에 `execFileSync`·`startSSE` 호출을 차단합니다([studio-pipeline.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/studio-pipeline.test.ts)가 자동 검증).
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

---

## 5. 멀티세션 실행 라운드 계획 (Round 1 → Round 2 → Round 3)

기준 커밋 `d81b9330`(선행 `c78b6a8c`) 위에서 **파일 소유권이 겹치지 않는 라운드 단위**로 세션을 실행하고, 각 라운드 사이에 통합 체크포인트(Integration Gate)를 둡니다.

```mermaid
flowchart TB
    BASE["기준선 커밋 d81b9330<br/>(L1 authoring-kit · spec-vault-rs · agent-catalog · 운영 문서)"]

    subgraph R1["Round 1 — 3세션 병렬 실행 (완료 · 커밋됨)"]
        S1["S1: Track A (T-01 · T-02 · T-03) ✓ 94017fdf<br/>scripts/ops-*.ts · evals package.json"]
        S2["S2: Track B+D (T-04 · T-05 · T-12) ✓ 4b3fca69<br/>packages/authoring-kit/test · crates/tests · scripts/ci-ops-gate"]
        S3["S3: Track C 진입 (T-06 · T-07) ✓ d1785f0d<br/>src/agent-catalog-loader.ts · src/mastra-mcp-gateway.ts"]
    end

    G1["통합 체크포인트 1 ✓ 완료<br/>ci:ops-gate 31/31 · ops:vault:dag 5/5 · ops:transports 6/6 · Round 2 deps 사전 설치"]

    subgraph R2["Round 2 — 3세션 병렬 실행 (완료 · 커밋됨)"]
        S4["S4: Track C (T-08) ✓ 86bc6aac<br/>src/acp-v2-adapter/* (ACP v2 Server)"]
        S5["S5: Track C (T-09) ✓ 1da702e9<br/>src/acp-client-bridge.ts (@mastra/acp 위임)"]
        S6["S6: Track D (T-10) ✓ 20d29ad8<br/>src/studio-storage.ts · studio-server.ts · Two-Store SQLite HITL"]
    end

    G2["통합 체크포인트 2 ✓ 완료<br/>Gate 1 7/7 + Gate 2 적대적 프로브 보완(BUG-1/2/3) 완료"]

    subgraph R3["Round 3 — 단독 통합 & 대형 파일 분할 완료"]
        S7["S7: Full-Stack 통합 E2E ✓ 2003f25b<br/>tests/fullstack-orchestration-e2e.test.ts · 가이드 3종 동기화"]
        S8["S8: Track D (T-11) ✓ 1929062a<br/>DAG · Studio · Slot-Filler 9개 내부 모듈 분할 + 32모듈 정적 가드"]
    end

    BASE --> S1 & S2 & S3
    S1 & S2 & S3 --> G1
    G1 --> S4 & S5 & S6
    S4 & S5 & S6 --> G2
    G2 --> S7 --> S8
```

### 5.1 Round 1 완료 직후 통합 체크포인트 절차 (메인 세션 수행)

3개 병렬 세션(`S1`, `S2`, `S3`)이 모두 종료되면 Round 2를 띄우기 전에 아래 순서대로 통합·커밋합니다.

1. **파일 경계 & 회귀 점검**: `git status --short`로 각 세션이 허용된 소유 파일만 수정했는지 확인하고, 세션 중 보고된 기존 파일 결함(예: `studio-server.ts`, `procedure-dag-compiler.ts`)이 있으면 이 시점에 일괄 수정.
2. **S3 계약 확인**: `agent-catalog-loader.ts`와 `mastra-mcp-gateway.ts`가 내보내는 `agentId ↔ Mastra AgentController Session / Workflow` 타입 계약을 확인해 Round 2(`S4`, `S5`) 프롬프트의 정확한 임포트 경로로 고정.
3. **통합 게이트 실행**: `S2`가 만든 단일 통합 CI 게이트(`ci:ops-gate`) + `S1`의 오프라인/라이브 스모크(`ops:smoke`, 필요 시 `ops:vault-dag-e2e`)를 실행해 전 트랙 0-exit 확인.
4. **트랙별 분리 커밋**:
   - `test(orchestration): add multi-domain live, vault-dag, and external-transport E2E harnesses` (`S1`)
   - `test(vault,ci): add Rust CAS stress, Cloudflare vault-edge smoke, and unified CI ops gate` (`S2`)
   - `feat(orchestration): add md-meta agent-catalog Mastra AgentController loader and MCP 2026-07-28 gateway` (`S3`)

### 5.2 Round 2 병렬 세션 3개 설계 (파일 비충돌 매트릭스 · `@mastra/acp@0.4.5` & `@mastra/libsql@1.34.0` 사전 설치 완료)

| 세션 | 태스크 | 선행 조건 | 독점 소유 파일 | 핵심 완료 기준 |
| :--- | :--- | :--- | :--- | :--- |
| **`S4`** | `T-08` ACP v2 Server Adapter | `S3` (`d1785f0d`) 완료 | `examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-v2-adapter/*`, `tests/acp-v2-adapter.test.ts` | `AgentBindingRegistry` / `CatalogAgentRuntime` 위에서 JSON-RPC 2.0 STDIO 핸들러 + **4대 의미 불변식**(입력 수락 ≠ 메시지 삽입, 취소 수신 ≠ 실행 종료, Thread 복원 ≠ 활성 Run 복원, 완료 ≠ 검증 통과) 단위/프로토콜 테스트 증명 |
| **`S5`** | `T-09` 외부 ACP Agent 위임 브리지 | `S3` (`d1785f0d`) 완료 | `examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-client-bridge.ts`, `tests/acp-client-bridge.test.ts` | `@mastra/acp@0.4.5`(`AcpAgent`, `createACPTool`) 및 표준 JSON-RPC 2.0 STDIO 클라이언트 → `AgentDelegationBridge(protocol: 'acp-v2')` 구현, 경량 모의 ACP 서버 픽스처로 `architecture-review.procedure.json` 위임 실행 + `validationPassed: false` fail-closed 차단 증명 |
| **`S6`** | `T-10` Studio 영속 SQLite Storage | Round 1 통합 완료 | `examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-storage.ts`, `src/studio-server.ts`, `src/studio-workflows.ts`, `src/procedure-dag-compiler.ts`, `src/slot-filler-workflow.ts`, `tests/studio-persistence-hitl.test.ts` | `storage?: MastraCompositeStore` 확장 + `@mastra/libsql@1.34.0`(`LibSQLStore`) 기반 `--storage-path` / `--vault-dir` 연결, Studio 종료 → 재기동 → 기존 `runId` `POST /api/studio/procedures/runs/:runId/resume` 정상 완료 E2E 통과 |

> [!NOTE]
> `@mastra/acp@0.4.5`와 `@mastra/libsql@1.34.0`을 통합 체크포인트 1에서 `examples/authoring-oa-sdk/spec-ops-agent-evals/package.json`에 미리 설치·커밋했으므로 Round 2 3개 세션(`S4`, `S5`, `S6`)은 **`package.json`/`pnpm-lock.yaml`을 전혀 건드리지 않고 100% 무충돌 병렬 실행**이 가능합니다.

### 5.3 Round 3 최종 통합 & 선택적 구조 정리

- **`S7` (Full-Stack 통합 E2E · 단독 세션)**:
  - `S3`(MCP 2026-07-28 + `AgentController`) + `S4`(ACP v2 Server) + `S5`(ACP Client Bridge) + `S6`(영속 Storage)을 단일 통합 시나리오로 결합.
  - 검증 흐름: 외부 클라이언트 MCP `list_agents`/`get_agent` → `AGENT-ARCHITECTURE-REVIEWER` 발견 → ACP v2 `session/new` + `session/prompt` + `session/request_permission` 승인 → `review-result.schema.json` 게이트 검증 → `SpecVault` 커밋 → Studio/Controller 재기동 후 Thread/HITL 복원 확인.
  - [orchestration-architecture.md](../guides/orchestration-architecture.md), [orchestration-server-operations.md](../guides/orchestration-server-operations.md), [orchestration-mastra-acp-md-meta.md](../guides/orchestration-mastra-acp-md-meta.md)를 "설계안/미구현"에서 "구현·검증 완료" 상태로 동기화.
- **`S8` (`T-11` 대형 파일 분할 · 선택 단독 세션)**:
  - 모든 기능 커밋이 끝난 뒤 `procedure-dag-compiler.ts`, `studio-workflows.ts`, `slot-filler-workflow.ts`를 공개 export 시그니처 100% 유지하며 책임별 내부 모듈로 분리하고 전체 `ci:ops-gate` 통과 확인.

---

## 6. Round 3 완료 이후 후속 과제 처리 현황 (Post-Round-3 Status)

`T-01` ~ `T-12` 및 Round 1~3(`S1` ~ `S8`)에 이어 Post-Round-3 후속 구현까지 반영된 현황입니다.

| 구분 | 과제 | 현재 상태 | 비고 / 잔여 의사결정 |
| :--- | :--- | :--- | :--- |
| **CI 자동화** | GitHub Actions([ops-gate.yml](../../.github/workflows/ops-gate.yml))에 포터블 `ci:ops-gate -- --ci-portable` + `cargo fmt --check` + `cargo clippy` 연동 | **완료** (`19/19 PASS` + `fmt` 0차이 + `clippy` 0경고) | 형제 저장소(`spec-management-platform` 등)가 필요한 `meta-check`/`upstream pins`는 로컬 전체 `pnpm run ci:ops-gate`(31/31)로 유지 |
| **CLI 운영 편의** | ACP v2 STDIO 서버(`acp:serve`) 및 MCP 2026-07-28 게이트웨이(`mcp:serve`, `mcp:serve:http`) 독립 CLI([mastra-mcp-cli.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-mcp-cli.ts)) 추가 | **완료** (STDIO EOF + HTTP SIGTERM `<3s` 검증) | [서버 기동 가이드](../guides/orchestration-server-operations.md) 동기화 완료 |
| **외부 ACP · 라이브 복원력** | 다중 외부 ACP 매트릭스([ops-acp-matrix.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/scripts/ops-acp-matrix.ts)) 및 `@mastra/acp` 타임아웃 재시도 복원력(`maxTimeoutRetries` / `retryBackoffMs`) | **완료** (`5/5 PASS`: 내장 3모드 + `OpenCode@2.3.2` + `gemini-cli@0.70.0`) | `claude`/`codex`가 네이티브 ACP 모드를 제공할 경우 후보 목록에 즉시 추가 가능 |
| **Studio UI 확장** | [studio-ui.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-ui.ts)에 `Storage`/`SpecVault` 배지, SQLite Run 복구 패널(카드 5), `GET /api/studio/agents` 기반 Agent Catalog & DAG 실행 패널(카드 6) 추가 | **완료** (`studio-pipeline.test.ts` + `studio-persistence-hitl.test.ts` 10/10 PASS) | — |
| **Edge 배포 정책 (가성비 우선)** | Cloudflare Workers(SQLite DO + R2) 레퍼런스 워커([vault-edge-worker](../../examples/authoring-oa-sdk/vault-edge-worker/README.md)) — 스테이징 보류 · 로컬 검증 후 프로덕션 단일 배포 | **로컬·드라이런 완료** (`wrangler types` · `deploy:dry-run` · `verify:local` PASS) | 과금 절감을 위해 별도 스테이징 미운영; 프로덕션도 기본은 0원 자가호스팅 Rust `spec-vault-rs` 우선, Edge 필요 시 단일 프로덕션만 배포 |
| **Type Registry 거버넌스** | `@oa-sdk/authoring-kit`·`@oa-sdk/mock-server` 경계 위반 15건(`boundary:double-assertion` 5건 · `boundary:unvalidated-deserialize` 35건) 제거 및 베이스라인 동기화 | **완료** (`type-registry:check` 0위반, 예산 증액 0) | `docs/internal/type-registry-baseline.json` 동기화 + 루트 CI 게이트 전항목 통과 |
| **패키지 승격 경계** | `spec-ops-agent-evals` 내 L2 오케스트레이션 런타임의 `packages/*` 승격 검토 | **의도적 보류 (L1/L2 경계 준수)** | [platform-scope.md](./platform-scope.md) Scope Reactivation 규칙 및 L1 무의존성 원칙에 따라 별도 Owner 결정 전까지 `examples/authoring-oa-sdk/spec-ops-agent-evals` 유지 |
| **저장소 공통 열린 작업** | 외부 문서 상호운용(`tools-table-file-io` 실무 제품 Excel/Google Sheets/Notion XLSX·CSV E2E) | **코덱 결함 3건 수정 완료 · Excel/Sheets/Notion 대기** | [table-file-io.ts](../../packages/tools/src/table-file-io.ts) 3건 수정 및 선택적 검증([tools-document-interop-2026-12-11.json](../reports/tools-document-interop-2026-12-11.json)) 완료; LibreOffice는 선택적 참고 하네스로만 유지하고 실무 타깃(Excel/Google Sheets/Notion) 미검증으로 `external-document-interop` claim은 `unverified` 유지 |

---

## 7. 안정화 & 폴리싱 완료 원장 (Stabilization & Polishing Ledger)

전체 저장소 보안·프로토콜·동시성·UI/UX·리소스 누수 감사 및 일괄 하드닝 완료 내역입니다 (`main` 푸시 완료, 전 게이트 PASS).

| 커밋 | 트랙 | 핵심 안정화 · 폴리싱 내역 | 검증 결과 |
| :--- | :--- | :--- | :--- |
| `28690c56` | `@oa-sdk/client` · `@oa-sdk/mock-server` | `204`/`205`/`304`/`HEAD` 널 바디 응답 크래시 수정, `AbortSignal` · `ReadableStream` `duplex: 'half'` · 스트림 취소 안전성, 쿼리/폼 프로토타입 키 충돌 차단 | `client` 281/281 · `mock-server` 818/818 PASS |
| `f95122af` | `@oa-sdk/authoring-kit` · `vault-edge-worker` | 순수 Web Standard 상수 시간 Bearer 검증·빈 토큰 fail-closed·사전 인증 DO 보호, 테넌트 R2 prefix 격리·`X-Vault-Key` `.`/`..` 차단, 멀티 부모 push 위상 정렬, `COMMIT_ID_MISMATCH`, pin 누락 fail-closed, HTTP `400`/`413`/`500`·`busy_timeout=5000`·`StringDecoder` | `authoring-kit` 41/41 · `vault-edge-worker verify:local` · `type-registry:check` 0위반 |
| `ccda1ee4` | `crates/spec-vault-rs` · CI | 상수 시간 인증·`--auth-env` fail-closed·`413` 바디 상한·`import_pack` OOM 상한, HTTP 동기화 non-2xx fail-closed·멀티 부모 push, `COMMIT_ID_MISMATCH`, `cargo fmt` 및 `ops-gate.yml` `cargo fmt --check` 연동 | `fmt --check` 0차이 · `clippy -D warnings` 0경고 · `cargo test` 9/9 PASS |
| `17df86b9` | Studio UI · Server · Storage | Procedure DAG 드롭다운(`res.procedures`)·`data-procedure` 스트림·`runKind: 'procedure-dag'` HITL 복구, `innerHTML` XSS 제거, 멀티 스테이지 HITL 유지, 스트림 중지/JSON 복사/접근성 UX, SSE 프록시 정리·`ERR_HTTP_HEADERS_SENT` 방지·4 MiB 상한·보안 헤더·경로 탈출 차단, `busy_timeout` 선행·동시 `resume` `409` 락 | `studio-pipeline` + `studio-persistence-hitl` 10/10 PASS |
| `62be2513` | ACP · MCP · Catalog · CLI | 멀티바이트 UTF-8 `StringDecoder`·`EPIPE` 가드, JSON-RPC `-32600`/`-32602` 규격 준수, ACP 취소 레이스/EOF 드레인·브리지 직렬화/`dispose()` 정리, MCP 4 MiB 상한·STDIO 큐 복구·IPv6 브래킷, Catalog 동시성/세션 누수/순환 `$ref` 가드, 4개 CLI `--help`/플래그 차단(`pnpm --` 호환), 테스트 NDJSON 버퍼링·타이머 정리 | `spec-ops-agent-evals` 12/12 (66 passed) · `ops:acp:matrix` 5/5 · `ci:ops-gate` 31/31 · `--ci-portable` 19/19 PASS |

---

## 8. 범용 멀티서피스 인증 & 조합형 게이트웨이 고도화 완료 원장 (Unified Auth & Gateway Ledger)

파일시스템 · MCP (`2026-07-28` HTTP/STDIO) · CLI · ACP v2 · Spec Vault (TS Node / Rust / Cloudflare Workers) · Studio HTTP/SSE · 조합형 멀티서피스 게이트웨이 전 계층에 단일 Fail-Closed 인증 및 기능 토큰(Capability Token) 체계를 부착한 고도화 완료 내역입니다.

- **공식 운영 가이드**: [멀티서피스 인증 & 조합형 게이트웨이 가이드](../guides/orchestration-auth-and-gateway.md)

| 트랙 | 핵심 구현 산출물 | 주요 보안 · 기능 보장 | 검증 결과 |
| :--- | :--- | :--- | :--- |
| **L1 TypeSpec SSOT & 순수 Web-Standard 코어** | [auth-policy.v1.tsp](../../packages/authoring-kit/tsp/auth-policy.v1.tsp) → [auth-policy.v1.schema.json](../../packages/authoring-kit/schemas/auth-policy.v1.schema.json), `packages/authoring-kit/src/auth/{core,mcp,gateway,edge}.ts`, `./auth-edge` 서브패스 | Zero `node:*`/Zero `Buffer`, `oa1.<b64url(claims)>.<b64url(hmac-sha256)>` 서명 토큰, 키 회전(`kid`)·`jti` 폐기·단조 권한 축소(`attenuatePrincipalToSignedToken`), 7대 서피스 계층 스코프·ACL 평가, BLAKE3 해시 감사 로그 | `tsp:check` 4/4 · `authoring-kit` 8 suites (49/49) · `type-registry:check` 0위반 |
| **L1 Node 어댑터 · 트랜스포트 · Vault · Edge · CLI** | `packages/authoring-kit/src/auth/{filesystem,cli,gateway-node,index}.ts`, [transports.ts](../../packages/authoring-kit/src/transports.ts), `vault/{remote,remote-node,portable-store,edge}.ts`, [cli/index.ts](../../packages/authoring-kit/src/cli/index.ts), [vault-edge-worker](../../examples/authoring-oa-sdk/vault-edge-worker/src/index.ts) | 심볼릭 링크 탈출(`realpath`)·Zero-Root-Pollution 차단 인증 FS(`/v1/fs/*`), `allowCwds` 정규화·환경변수 화이트리스트·하위 토큰 축소 전달 인증 CLI(`/v1/cli/exec`), MCP Streamable HTTP 클라이언트(`executeStreamableHttpMcpTool`), 조합형 게이트웨이(`/_gateway/whoami`, 헤더 스푸핑 제거, 슬라이딩 윈도우 `429`, loopback 프록시 SSRF 가드), Edge `VAULT_SIGNING_SECRET`/`VAULT_AUTH_POLICY_JSON` DO 사전 차단, `oa-authoring auth <issue\|verify\|inspect\|check-policy>` | `vault-edge-worker` `typecheck` · `deploy:dry-run` · `verify:local` (실제 `workerd` DO SQLite + R2 + `oa1.*`) PASS |
| **Rust Data-Plane (`spec-vault-rs`)** | [auth.rs](../../crates/spec-vault-rs/src/auth.rs), [server.rs](../../crates/spec-vault-rs/src/server.rs), [mcp.rs](../../crates/spec-vault-rs/src/mcp.rs), [main.rs](../../crates/spec-vault-rs/src/main.rs) | 외부 크레이트 0개 FIPS 180-4 SHA-256 + RFC 2104 HMAC-SHA256 `oa1.*` 검증(RFC 4231 벡터 + TS 발급 토큰 실서버 상호 운용 검증), `serve`/`mcp` `--auth-secret-env` 지원 및 MCP `tools/list` 필터링·`_meta.authorization` 스트리핑 | `cargo fmt --check` 0차이 · `clippy -D warnings` 0경고 · `cargo test` 11/11 · TS↔Rust HTTP/STDIO 상호 운용 PASS |
| **L2 MCP · Studio · ACP v2 · 통합 게이트웨이** | [auth.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/auth.ts), [mastra-mcp-gateway.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-mcp-gateway.ts), [studio-server.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-server.ts), [studio-ui.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-ui.ts), `acp-v2-adapter/*`, [acp-client-bridge.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-client-bridge.ts), [unified-gateway-server.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/unified-gateway-server.ts) | MCP HTTP/STDIO `AuthEngine` + 제로 카피 `createFetchHandler()`, Studio 라우트 스코프·`allowWorkspaces` 격리·UI `sessionStorage` 토큰 입력, ACP v2 호출자 인증·세션 소유자 격리(`SESSION_OWNER_MISMATCH`)·`maxWorkspacePolicy` 상한·외부 브리지 자격증명 전달, 단일 포트 fail-closed 통합 게이트웨이(`gateway:serve`) | `spec-ops-agent-evals` 13 suites (70/70) · `ops:acp:matrix` 5/5 · `ci:ops-gate` 31/31 · `--ci-portable` 19/19 PASS |
| **AOP 횡단 관심사 정렬 · 보안 경화 · 15대 서브패스 문서 정리** | [aop/index.ts](../../packages/authoring-kit/src/aop/index.ts) (`./aop`), [auth/aspects.ts](../../packages/authoring-kit/src/auth/aspects.ts), [auth/gateway.ts](../../packages/authoring-kit/src/auth/gateway.ts), [auth/filesystem.ts](../../packages/authoring-kit/src/auth/filesystem.ts), [auth/cli.ts](../../packages/authoring-kit/src/auth/cli.ts), [aop.test.ts](../../packages/authoring-kit/test/aop.test.ts), [orchestration-auth-and-gateway.md](../guides/orchestration-auth-and-gateway.md) 및 10개 정본 문서 동기화 | 순수 Web Standard AOP 커널(`JoinPoint`/`Pointcut`/`Advice`/`Aspect`/`Weaver`, `AOP_ORDER` 10→70→100), 도메인 중립 애스펙트(RateLimit·Telemetry·Timeout·SecurityHeaders) + 보안 애스펙트(Auth·Attenuation·Audit·MCP·HeaderSanitization) 분리, Gateway/FS/CLI/L2 통합 게이트웨이 실제 AOP 위버 전환, TS·Rust RFC 4648 §3.5 Base64URL 서명 비가변성 경화, 15대 서브패스 문서 일괄 정합화 | `@oa-sdk/authoring-kit` 9 suites (54/54) · `spec-vault-rs` 11/11 · `ci:ops-gate` 31/31 · `--ci-portable` 19/19 · `type-registry:check` 0위반 PASS |
| **독립 `@oa-sdk/auth-gateway` 분리 & `qa-sdk` 4대 권한 애스펙트 통합** | [`packages/auth-gateway`](../../packages/auth-gateway/README.md) (10 서브패스: `.`, `./aop`, `./coord-index`, `./matrix`, `./fsm`, `./edge-guard`, `./auth`, `./gateway`, `./edge`, `./node`), [`packages/authoring-kit/tsup.config.ts`](../../packages/authoring-kit/tsup.config.ts), [ci-ops-gate.ts](../../scripts/ci-ops-gate.ts) (`A0.*`), [release-policy.json](./release-policy.json), [api-index.md](./api-index.md#auth-gateway-oa-sdkauth-gateway), [orchestration-auth-and-gateway.md](../guides/orchestration-auth-and-gateway.md) | `@oa-sdk/authoring-kit`에서 AOP·인증·게이트웨이를 독립 패키지로 추출(100% 하위 호환 named re-export + 자체 인라인 엣지 번들 유지), `qa-sdk` 좌표 압축·WebCrypto `VersionedBitmap`·Structural-Zero Fail-Closed(`PASS1_MATRIX=22`), 서명 Permission Matrix·이중 키 회전·Dry-Run Diff(`PASS1_MATRIX=22`), 단방향 3-State 리소스 수명주기 FSM(`UNREGISTERED→REGISTERED→DELEGATED`, `INV-01`/`INV-02`, `PASS2_INSTANCE=25`) & `#20` 비순환 관측 평면(`OBSERVE=12`, Structural-Zero 누수/Cramér's V), 순수 Web Edge Guard(`EDGE_GUARD=15`) 통합 및 9계층 E2E 검증 | `@oa-sdk/auth-gateway` 6/6 · `@oa-sdk/authoring-kit` 54/54 · `ci:ops-gate` 34/34 · `--ci-portable` 22/22 · `vault-edge-worker` · `spec-vault-rs` 11/11 · `type-registry:check` 0위반 PASS |
