# 오케스트레이션 에이전트 운영 가이드

실무 문서 작성, 레시피 생성, 멀티스테이지 DAG 및 4대 트랜스포트 실행, GPT-6 3티어 라우팅, HITL 승인, CLI 일괄 평가, CI 무결성 게이트, 장애 대응까지 **에이전트 운영 표준 절차**를 정리한 정본입니다.

- 시스템 구조 · 의존성 경계: [오케스트레이션 시스템 아키텍처](./orchestration-architecture.md)
- 서버 기동 · 포트 · 엔드포인트: [오케스트레이션 서버 운영 가이드](./orchestration-server-operations.md)
- 횡단 관심사 AOP · 멀티서피스 인증 & 게이트웨이: [AOP 인증 & 조합형 게이트웨이 가이드](./orchestration-auth-and-gateway.md)
- 프레임워크 비교 평가 기준선: [오케스트레이션 평가 하네스 & 벤치마크](./orchestration-eval-benchmarks.md)

---

## 1. 5계층 실행 파이프라인 & 런타임 선택 기준

```mermaid
flowchart TD
    IN["1. 컨텍스트 · 레시피 · 슬롯 번들러 (4계층 프롬프트 L0-L3 / OpenSlotScanner)"] --> ROUTER["2. GPT-6 티어 라우터 (resolveModelLadder / resolveOrchestrationLadder)"]
    ROUTER --> RT{"3. 실행 런타임"}
    RT -->|1순위 프로덕션 DAG · HITL| M["mastra (Agent + .dountil / .then/.parallel/.branch + suspend/resume + /v1/responses)"]
    RT -->|경량 스트리밍 · 구조화 생성| AI["ai-sdk (Vercel AI SDK v7 /v1/responses generateText + Output.object)"]
    RT -->|비교 평가 전용| EV["langgraph / langchain / direct / omp"]
    M & AI & EV --> GATES["4. 결정적 5-게이트 검증기 (meta check --strict · ttsc-doc sync · doc audit · task check · MissingLinkGate)"]
    GATES -->|Pass| HITL{"HITL 승인 / 봉인"}
    HITL -->|approved & commitToTarget| COMMIT["원자적 커밋 + rh3:/b3: 봉인 + SpecVault 커밋 + Langfuse 9종 v3 Scores"]
    GATES -->|Fail & attempt < maxAttempts| REM["한국어 복구 체크리스트 (formatGateRemediationFeedback) + 상위 티어 승격"]
    REM --> ROUTER
```

| 런타임 | 구현 모듈 | OpenAI API | 권장 운영 용도 |
| :--- | :--- | :--- | :--- |
| **`mastra` (1순위 프로덕션)** | [mastra-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-runner.ts) · [studio-workflows.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-workflows.ts) · [procedure-dag-compiler.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/procedure-dag-compiler.ts) | `POST /v1/responses` | 실무 문서 작성·레시피 생성·멀티스테이지 DAG·4대 트랜스포트·HITL `suspend`/`resume`·SpecVault 연계 |
| **`ai-sdk`** | [aisdk-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/aisdk-runner.ts) · [slot-filler-workflow.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/slot-filler-workflow.ts) | `POST /v1/responses` | 경량 UI 스트리밍, 단일 구조화 JSON 생성(`Output.object`) |
| **`langgraph` / `langchain` / `direct`** | [langgraph-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/langgraph-runner.ts) · [langchain-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/langchain-runner.ts) · [direct-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/direct-runner.ts) | Chat Completions (비교용) | 프레임워크 비교 벤치마크 및 회귀 기준선 측정 |
| **`omp` (선택적 레거시)** | [omp-runner.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/omp-runner.ts) | 외부 `omp` CLI | 외부 OAuth CLI 어댑터(기본 글쓰기 파이프라인에서는 비권장) |

---

## 2. GPT-6 3티어 라우팅 & 품질 정책

[routing.ts](../../packages/authoring-kit/src/routing.ts)(`resolveModelLadder`)와 [orchestration.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/orchestration.ts)(`resolveOrchestrationLadder`)가 작업 단계(`stage`)·중요도(`criticality`)·품질 모드(`qualityMode`)에 따라 모델과 `reasoning_effort` 사다리를 결정합니다.

| 품질 모드 (`qualityMode`) | 1차 모델 | 실패 시 자동 에스컬레이션 사다리 | 권장 운영 시나리오 |
| :--- | :--- | :--- | :--- |
| **`cost-first` (Studio 기본값)** | `gpt-6-luna` (`effort: none`) | `gpt-6-luna@none` → `gpt-6.1-terra@medium` → `gpt-6.2-sol@medium` | 일상 스펙 작성·슬롯 필링·Studio 대화형 운영 (최저 비용·지연) |
| **`balanced` (CLI Eval 기본값)** | 단계·중요도별 자동 배치 (Tier 1 `luna@none` / Tier 2 `terra@low` / Tier 3 `sol@medium`) | Tier 1: `luna` → `terra` → `sol` / Tier 2: `terra` → `sol` / Tier 3: `sol` | 신규 설계·허브 연동·CI 품질 검증 |
| **`high-quality`** (또는 `criticality: critical`, `contract-governance`, `critical-release`) | `gpt-6.2-sol` (`effort: medium`) | `gpt-6.2-sol@medium` 직행 | 계약 거버넌스, Breaking 변경, 릴리스 게이트 |

> **파라미터 가드**: `gpt-6.2-sol`은 `reasoningEffort: 'none'`을 HTTP `400`으로 거부하므로, 모든 러너는 `clampReasoningEffortForModel(model, effort)`로 최소 `'low'` 이상으로 보정합니다.

---

## 3. 실전 운영 시나리오 (A ~ E)

### 시나리오 A: Studio API 단일 문서 작성 · 레시피 생성 (HITL)

```bash
# 1. 문서 작성 실행 (격리 스테이징 -> 5-게이트 .dountil() -> HITL suspend)
curl -N -X POST http://127.0.0.1:8788/api/studio/author/stream \
  -H 'content-type: application/json' \
  -d '{
    "workspace": "spec-ops",
    "caseId": "case-01-api-spec-add",
    "qualityMode": "cost-first",
    "maxRetries": 2
  }'

# 2. suspend된 runId 미리보기(pendingFiles, gatesPassed, langfuseTraceId) 확인
curl -s http://127.0.0.1:8788/api/studio/runs/<runId>

# 3. 검토 후 승인 및 원자적 커밋 (반려 시 approved: false)
curl -s -X POST http://127.0.0.1:8788/api/studio/runs/<runId>/resume \
  -H 'content-type: application/json' \
  -d '{"approved": true, "commitToTarget": true, "reviewerNote": "LGTM"}'
```

- 신규 레시피 생성은 `POST /api/studio/recipes/stream` (`{ recipeId, domainDescription, qualityMode }`) → `suspend` 확인 → `POST /api/studio/runs/<runId>/resume` 순서로 동일하게 운영합니다.

### 시나리오 B: 멀티스테이지 DAG 청사진 & 4대 트랜스포트 운영

하나의 `ProcedureBlueprint`(`md-meta-procedure-blueprint/v1`)에서 `slot-fill`, `pm-dispatch-eval`, `cli-json-step`, `mcp-agent-step`, `md-hitl-ledger`를 Kahn 위상 정렬 계층별로 `.then()` · `.parallel()` · `.branch()` 실행합니다.

```bash
# 1. 청사진 및 위상 계층 조회
curl -s "http://127.0.0.1:8788/api/studio/procedures?workspace=evidence-flow-graph"

# 2. 전체 DAG 실행 (UIMessageStream 스트리밍)
curl -N -X POST http://127.0.0.1:8788/api/studio/procedures/run/stream \
  -H 'content-type: application/json' \
  -d '{
    "workspace": "evidence-flow-graph",
    "blueprintId": "evidence-flow-procedure",
    "qualityMode": "cost-first",
    "commitToTarget": true
  }'

# 3. HITL 단계 승인 재개 (후속 단계 완료 + rh3:/b3: 봉인 + 원자적 커밋)
curl -s -X POST http://127.0.0.1:8788/api/studio/procedures/runs/<runId>/resume \
  -H 'content-type: application/json' \
  -d '{"approved": true, "commitToTarget": true, "reviewerNote": "Stage approved"}'
```

- **참조 멀티도메인 청사진 3종**:
  - [meeting-hitl-ledger.procedure.json](../../examples/authoring-oa-sdk/spec-ops-agent-evals/blueprints/meeting-hitl-ledger.procedure.json): `meeting-cli` 초기화 → `05-feedback-queue.md` HITL `suspend`/`resume` + `sync`/`verify` → `meeting-mcp` 상태 조회
  - [video-projection-workbench.procedure.json](../../examples/authoring-oa-sdk/spec-ops-agent-evals/blueprints/video-projection-workbench.procedure.json): `writing-mcp` 비디오 모델 조회 → `md-workbench models --audit` (`pinnedMode: true`)
  - [novel-episode-handoff.procedure.json](../../examples/authoring-oa-sdk/spec-ops-agent-evals/blueprints/novel-episode-handoff.procedure.json): L2 `pm-dispatch-eval`(`CONF-ART` 격리) → `novel-cli catalog-list --json`
- **Spec Vault 연계**: `ProcedureDagRuntime`에 `vault`를 주입하면 `suspend` 시 `draft/<runId>` 브랜치로 자동 커밋되고, 최종 승인 시 `main`에 2-부모 병합 커밋(`runId` · `langfuseTraceId` · `irDigest` 출처 포함) 후 원격(`push-on-commit`/`mirror`)으로 동기화됩니다.

### 시나리오 C: 단일 단계 슬롯 필링 (`llm` 자동 vs `manual` 수동 폼)

```bash
# 1. 오픈 슬롯 + candidateTargets(유효 section-ref) + Axis A 소유 경로 조회
curl -s "http://127.0.0.1:8788/api/studio/slots?workspace=evidence-flow-graph&stageId=stage-1-nodes"

# 2. 단일 단계 실행 (수동 폼 적용 시 mode: "manual" + manualProposals)
curl -N -X POST http://127.0.0.1:8788/api/studio/stages/fill/stream \
  -H 'content-type: application/json' \
  -d '{
    "workspace": "evidence-flow-graph",
    "stageId": "stage-1-nodes",
    "mode": "llm",
    "qualityMode": "cost-first",
    "commitToTarget": false
  }'

# 3. HITL 승인 재개
curl -s -X POST http://127.0.0.1:8788/api/studio/stages/runs/<runId>/resume \
  -H 'content-type: application/json' \
  -d '{"approved": true, "commitToTarget": true}'
```

### 시나리오 D: CLI 일괄 평가 & 스모크 실행 ([cli.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/cli.ts))

```bash
cd examples/authoring-oa-sdk/spec-ops-agent-evals

# 1. 오프라인 전체 회귀 (API 키 불필요)
pnpm run typecheck && pnpm run test

# 2. Mastra cost-first 단건 스모크 + Langfuse Cloud 실측 검증
node --import tsx src/cli.ts --framework mastra --routing tiered --quality cost-first \
  --cases case-01-api-spec-add --retries 2 --langfuse --verify-langfuse

# 3. 전체 8과제 Mastra / AI SDK v7 실행 및 결과 저장
pnpm run eval:mastra:cost -- --langfuse --verify-langfuse --out /tmp/mastra-cost-report.json
pnpm run eval:aisdk -- --routing tiered --quality balanced --langfuse --verify-langfuse
```

### 시나리오 E: 신규 도메인 온보딩 & CI 무결성 게이트 (`oa-authoring` CLI)

```bash
# 1. 단일 .tsp SSOT 스캐폴딩 -> AST/IR 9대 의미 검사 -> 전체 산출물 컴파일
oa-authoring tsp scaffold --domain my-domain --out tsp/my-domain.tsp
oa-authoring tsp inspect  --entry tsp/my-domain.tsp --mermaid --json
oa-authoring tsp compile  --entry tsp/my-domain.tsp --out-dir schemas \
  --emit-types generated/types.d.ts --emit-guards generated/guards \
  --emit-profile config/profile.json --emit-ir generated/spec.ir.json --emit-mermaid generated/spec-graph.mmd

# 2. 선언형 작성 가이드 비파괴 동기화 (상단 oa-authoring 마커만 갱신, 하단 ttsc-doc/Backlinks 보존)
oa-authoring guide sync --spec config/authoring-guide.json --file docs/DOCUMENTATION-GUIDE.md

# 3. CI 상시 차단 게이트 (드리프트 · 청사진 · 핀 · 스캔 · Breaking 스키마 차단)
oa-authoring tsp check --entry tsp/my-domain.tsp --out-dir schemas --json
oa-authoring guide check --spec config/authoring-guide.json --file docs/DOCUMENTATION-GUIDE.md --json
oa-authoring blueprint validate --dir . --json
oa-authoring pins verify --json
oa-authoring scan verify --dir . --baseline baseline.scan.json --json
oa-authoring vault commit --workspace . --message "CI check" --entry tsp/my-domain.tsp --reject-breaking --json

# 4. 저장소 통합 Ops Gate & 거버넌스 검증 (oa-sdk 루트)
pnpm run ci:ops-gate                  # 로컬 전체 31/31 게이트 (L1 TS/Rust · 4 도메인 · L2 Evals/Smoke · Phase F 1B 변조 차단)
pnpm run ci:ops-gate -- --ci-portable # GitHub Actions 포터블 19/19 게이트
pnpm run ci:ops-gate -- --help        # 단계 필터(--only) 및 플래그 도움말
pnpm run type-registry:check          # 경계 위반(any/double-assertion/unvalidated-deserialize) 0건 검증
```

---

## 4. 관측성 (Langfuse Cloud) & 장애 트러블슈팅

[langfuse-telemetry.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/langfuse-telemetry.ts)는 `@langfuse/otel`(`LangfuseSpanProcessor`)과 `@langfuse/tracing`(`traceGeneration`)을 결합해 시도별 `generation` 스팬과 **9종 v3 스코어**(`first_shot_passed`, `final_passed`, `gate_*`, `escalated`, `attempts_count`, `duration_ms`)를 기록하고 `--verify-langfuse`로 적재 여부를 사후 실측 검증합니다.

| 증상 / 오류 코드 | 원인 | 대응 조치 |
| :--- | :--- | :--- |
| `EADDRINUSE` (`127.0.0.1:8788`) | Studio 서버와 Spec Vault 서버가 기본 포트 `8788` 충돌 | Studio는 `--port 8788`, Spec Vault는 `--port 8789`로 분리 기동 |
| `OPENAI_API_KEY was not found` | 프로세스 환경변수 및 로컬 `.env` 후보에 유효한 키 없음 | `oa-sdk/.env` 또는 `spec-ops-agent-evals/.env`에 설정, 또는 `--openai-env <path>` 전달 |
| `CONF_NAMESPACE_COLLISION` | 동일 청사진 내 PM 계약(`CONF-ART-*`)과 회의 원장(`CONF-01`) 혼용 | PM 절차와 Meeting 원장 절차를 별도 `*.procedure.json` 청사진으로 분리 |
| `Zero Root Pollution violation` | `novel-engine-ts/` 또는 `google-tools/` 루트 경로 직접 쓰기 시도 | `--dir` / `ledgerDir` / `cwd`를 `{{artifactDir}}` 또는 `<repo>/artifacts/runs/<runId>/`로 변경 |
| `Refused non-loopback dashboardUrl` (HTTP `400`) | `/api/studio/meeting-events/proxy`에 외부 호스트 전달 | `http://127.0.0.1:<port>` 또는 `http://localhost:<port>`만 허용 (SSRF 방어) |
| `404 Run not found` on `/resume` | `--storage-path` 미지정(`InMemoryStore`) 상태에서 Studio 재기동으로 핸들 소실 | `--storage-path .studio/studio.db`(Two-Store SQLite 영속화) + `--vault-dir` 지정 기동 |
| `HTTP 409` (`status=resuming` / `is not suspended`) | 동일 `runId`에 중복 `resume` 요청 또는 이미 완료·반려된 실행 재개 시도 | 진행 중 요청 완료 대기 후 `GET /api/studio/runs/:runId`로 최신 상태 확인 |
| `HTTP 413 Payload Too Large` | 요청 본문 상한 초과 (Studio/MCP HTTP 4 MiB, Spec Vault HTTP 128 MiB) | 대용량 아티팩트는 파일/Spec Vault 블롭 경로 참조로 분할 전달 |
| `--auth-env` 환경변수 미설정/공백 오류 | `vault serve` / `spec-vault serve`가 fail-closed로 빈 토큰 기동을 차단 | `export VAULT_TOKEN="<strong-token>"` 설정 후 재기동 |
| `HTTP 409 CAS_MISMATCH` / `CONFLICT_DIVERGED_REF` | 동시 두 워크스페이스가 동일 Spec Vault 브랜치를 분기 수정 | `oa-authoring vault fetch` → `diff` 확인 후 병합/재커밋(덮어쓰기 차단 정책) |
| `Unknown workspace '<id>'` | 내장 4종(`spec-ops`, `evidence-flow-graph`, `character-bible`, `agent-catalog`) 외 미등록 ID | 런타임 생성 시 `workspaceDirs: { '<id>': '<abs-path>' }` 등록 |
