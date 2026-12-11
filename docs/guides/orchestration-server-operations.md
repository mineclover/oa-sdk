# 오케스트레이션 서버 기동 & 운영 가이드

Studio 오케스트레이션 서버, Spec Vault 원격 동기화 서버(TypeScript / Rust / Cloudflare DO), Meeting SSE 프록시, STDIO MCP 서버의 **환경 변수 설정, 포트 배치, 기동 명령, 전체 HTTP/SSE API, 상태 영속화 운영 규약**을 정의하는 서버 운영 정본입니다.

- 시스템 구조 · 의존성 경계: [오케스트레이션 시스템 아키텍처](./orchestration-architecture.md)
- 에이전트 실행 · HITL · DAG 운영: [오케스트레이션 에이전트 운영 가이드](./orchestration-agent-operations.md)
- Mastra + ACP v2 + MCP + `md-meta` 개념 정본: [Mastra + ACP v2 + MCP + `md-meta` 개념 정본](./orchestration-mastra-acp-md-meta.md)
- 범용 멀티서피스 인증 & 조합형 게이트웨이: [범용 멀티서피스 인증 & 조합형 게이트웨이 가이드](./orchestration-auth-and-gateway.md)
- Spec Vault 프로토콜 상세: [Spec Vault & Workspace Scanner](./spec-vault-vcs.md) · [Rust Data-Plane (`spec-vault-rs`)](../../crates/spec-vault-rs/README.md)

---

## 1. 최초 설치 · 빌드 및 환경 변수(`.env`) 규칙

### 1.1 최초 1회 빌드 & 오프라인 정상 확인

```bash
# 1. oa-sdk 루트에서 @oa-sdk/authoring-kit 선행 빌드 (oa-authoring CLI 및 dist/ 생성)
pnpm --filter @oa-sdk/authoring-kit build

# 2. 독립 패키지 설치 및 오프라인 회귀 + 라이브 멀티서버/Rust 스모크 확인
cd examples/authoring-oa-sdk/spec-ops-agent-evals
pnpm install
pnpm run typecheck && pnpm run test
pnpm run ops:smoke
# (선택) 실제 OpenAI /v1/responses + Langfuse Cloud 포함 라이브 스모크
pnpm run ops:smoke:live

# 3. (선택) 고성능 Rust Data-Plane 빌드
cargo build --manifest-path ../../../crates/spec-vault-rs/Cargo.toml
```

### 1.2 환경 변수 탐색 우선순위 ([env-loader.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/env-loader.ts))

시크릿 원문은 로그·JSON 리포트·Langfuse 트레이스에 절대 출력하지 않습니다.

| 변수 | 용도 | 탐색 순서 (상위 우선) | 기본값 / 비고 |
| :--- | :--- | :--- | :--- |
| `OPENAI_API_KEY` | 라이브 에이전트/Studio 실행 필수 | `process.env` → `--openai-env` → `spec-ops-agent-evals/.env(.local)` → `spec-ops/.env(.local)` → `oa-sdk/.env(.local)` | 플레이스홀더(`your_*`, `changeme`, `example`, `...`) 자동 무시 |
| `OPENAI_BASE_URL` | OpenAI 엔드포인트 오버라이드 | `OPENAI_API_KEY`와 동일 | `https://api.openai.com/v1` (프로덕션 경로는 `POST /v1/responses`) |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` / `LANGFUSE_BASE_URL` (또는 `LANGFUSE_HOST`) | Langfuse Cloud OTel 관측 (선택) | `process.env` → `--langfuse-env` → `spec-ops-agent-evals/.env(.local)` → `oa-sdk/.env(.local)` → `LANGFUSE_ENV_CANDIDATES` | 미설정 또는 `LANGFUSE_ENABLED=false` 시 Noop 텔레메트리로 동작 |
| `VAULT_TOKEN` (임의 이름 가능) | Spec Vault HTTP Bearer 인증 (선택) | `--auth-env <ENV_NAME>` 지정 시 `process.env[ENV_NAME]` | 서버(`vault serve`)와 클라이언트(`vault remote add --auth-env`)가 공유 |
| `NOVEL_ENGINE_ROOT` · `NOVEL_ENGINE_MD_META_DIR` · `GOOGLE_TOOLS_ROOT` · `GOOGLE_TOOLS_PIN_PATH` · `SPEC_MANAGEMENT_PLATFORM_ROOT` · `SPEC_PLATFORM_CLI_PATH` · `MD_META_CORE_ENTRY` | 외부 엔진/핀 경로 오버라이드 (선택) | `process.env` | CI 또는 타 머신 이식 시 로컬 기본 경로 대체 |

---

## 2. 표준 포트 배치표 (포트 충돌 방지)

> [!WARNING]
> **포트 `8788` 기본값 충돌 주의**: Studio 서버([studio-server.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-server.ts))와 Spec Vault HTTP 서버(`oa-authoring vault serve` 및 Rust `spec-vault serve`) 모두 **기본 포트가 `8788`**입니다. 같은 머신에서 동시 기동할 때는 반드시 Spec Vault 서버에 `--port 8789`를 지정해 분리하세요.

| 서버 | 역할 | 기본 바인딩 | 권장 동시 포트 | 기동 명령 |
| :--- | :--- | :--- | :--- | :--- |
| **Studio 오케스트레이션 서버** | Mastra 워크플로·DAG 실행, AI SDK v7 `UIMessageStream` SSE, HITL 승인 UI/API, 핀 검증, Meeting SSE 프록시, 영속 SQLite 재기동 복구 | `127.0.0.1:8788` (`--host`, `--port`, `--storage-path`, `--vault-dir`) | **`8788`** | `cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run studio:serve -- --port 8788 --storage-path .studio/studio.db --vault-dir ../agent-catalog` |
| **Spec Vault HTTP 서버 (TS)** | `.spec-vault` 원격 동기화 서버(`spec-vault-sync/v1`, CAS Ref + BLAKE3 블롭) | `127.0.0.1:8788` (`--host`, `--port`, `--auth-env`) | **`8789`** | `node packages/authoring-kit/dist/cli/index.js vault serve --vault-dir <dir>/.spec-vault --host 127.0.0.1 --port 8789 --auth-env VAULT_TOKEN` |
| **Spec Vault HTTP 서버 (Rust 대안)** | 고동시성 `axum` 무잠금 블롭 서버 (TS와 100% 프로토콜 호환) | `127.0.0.1:8788` | **`8789`** (TS 대체) | `crates/spec-vault-rs/target/debug/spec-vault serve --vault-dir <dir>/.spec-vault --host 127.0.0.1 --port 8789 --json` |
| **통합 인증 게이트웨이** | `createAuthGateway` 기반 단일 진입점(`/_gateway/whoami`, `/api/studio/*`, `/mcp`, `/v1/vault/*`, `/v1/fs/*`, `/v1/cli/*`, 429 레이트 리미트, fail-closed 필수 인증) | `127.0.0.1:8795` (`--auth-env`, `--auth-secret-env`, `--auth-policy`) | **`8795`** | `cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run gateway:serve -- --port 8795 --auth-secret-env OA_AUTH_SECRET --fs-root ../agent-catalog --vault-dir ../agent-catalog` |
| **Mastra MCP 2026-07-28 서버** | `MastraAgentCatalogMcpServer` (`mcpVersion: 2`, `list_agents` · `get_agent` · `call_agent` · 추천 워크플로, 선택 인증/도구 필터링) | STDIO 또는 Streamable HTTP `127.0.0.1:<port>/mcp` | **`8790`** (HTTP) / STDIO | `cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run mcp:serve` (또는 `pnpm run mcp:serve:http -- --auth-secret-env OA_AUTH_SECRET`) |
| **ACP v2 Adapter STDIO 서버** | JSON-RPC 2.0 STDIO 서버 (`src/acp-v2-adapter/cli.ts`: `initialize` · `session/new` · `session/resume` · `session/prompt` · `session/cancel` · `session/close`) | 없음 (STDIO NDJSON, 로그는 `stderr`) | — | `cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run acp:serve -- --agent-id AGENT-ARCHITECTURE-REVIEWER` |
| **Cloudflare Edge Vault Worker** | `@oa-sdk/authoring-kit/vault-edge` (SQLite Durable Object + R2, 제로 `nodejs_compat`) | 로컬 `workerd` (`port: 0`) / 프로덕션 단일 배포(스테이징 미운영; 가성비 우선 시 Rust 자가호스팅 권장) | — | `cd examples/authoring-oa-sdk/vault-edge-worker && pnpm run verify:local` ([README](../../examples/authoring-oa-sdk/vault-edge-worker/README.md)) |
| **Meeting Dashboard SSE 업스트림** | Studio `/api/studio/meeting-events/proxy`가 릴레이하는 루프백 SSE 원본 | `http://127.0.0.1:4173` | **`4173`** | 외부 `meeting-cli dashboard` 실행 (비루프백 URL은 HTTP `400` 차단) |
| **STDIO MCP 도구 서버** | `novel-mcp` · `writing-mcp` · `meeting-mcp` · `spec-vault mcp` | 없음 (STDIO) | — | DAG `mcp-agent-step`이 단계별 격리 기동/종료, 또는 `spec-vault mcp --workspace <dir>` |

---

## 3. Studio 오케스트레이션 서버 운영

### 3.1 기동 및 헬스체크

```bash
# 포트 점유 사전 확인 (8788/8789가 이미 사용 중이면 빈 포트 지정)
lsof -iTCP:8788,8789 -sTCP:LISTEN || echo "8788/8789 free"

cd examples/authoring-oa-sdk/spec-ops-agent-evals

# (개발·일회성) 기본 인메모리 기동
pnpm run studio:serve -- --port 8788
# [studio] Listening on http://127.0.0.1:8788 (langfuse=true, persistentStorage=false, vault=false, modelPolicy=cost-first)

# (프로덕션·재기동 안전 HITL) 영속 SQLite Storage + SpecVault 연결 기동
pnpm run studio:serve -- \
  --host 127.0.0.1 \
  --port 8788 \
  --storage-path .studio/studio.db \
  --vault-dir /abs/path/to/workspace
# [studio] Listening on http://127.0.0.1:8788 (langfuse=true, persistentStorage=true, vault=true, modelPolicy=cost-first)

# 상태(persistentStorage 플래그 포함) · 등록 워크스페이스 · 업스트림 핀 · 영속 실행 목록 확인
curl -s http://127.0.0.1:8788/api/studio/health
curl -s http://127.0.0.1:8788/api/studio/workspaces
curl -s http://127.0.0.1:8788/api/studio/pins
curl -s http://127.0.0.1:8788/api/studio/runs
```

- CLI 플래그는 `--flag value`, `--flag=value`, `pnpm --` 패스스루, `-h`/`--help`를 모두 지원하며(`--port`, `--host`, `--storage-path`, `--vault-dir`, `--auth-env`, `--auth-secret-env`, `--auth-policy`), 미지원 플래그 또는 빈 인증 환경변수 전달 시 fail-closed로 즉시 종료합니다. `SIGINT`/`SIGTERM` 수신 시 활성 실행·SQLite를 안전하게 정리합니다.
- HTTP 보안·경계 가드: 모든 응답에 `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`를 기본 적용합니다. 요청 본문은 4 MiB 초과 시 `HTTP 413`, 잘못된 JSON·퍼센트 인코딩·쿼리 경로 탈출(`..`)은 `HTTP 400`으로 차단하며, SSE 클라이언트 연결이 끊기면 진행 중인 스트림을 즉시 중단(`AbortSignal`)합니다.
- `--vault-dir`은 워크스페이스 루트(`<dir>`, 내부 `.spec-vault/` 자동 열기·초기화) 또는 `.spec-vault` 디렉터리 경로(`basename === '.spec-vault'` 자동 감지) 모두 허용하며, 초기화된 `SpecVaultManager`가 `ProcedureDagRuntime`에 자동 연결됩니다.
- `GET /api/studio/health`는 `status`, `engine`, `defaultQualityMode`, `langfuseEnabled`, `persistentStorage` (`boolean`), `vaultEnabled` (`boolean`), `activeRuns`, `workspaces`를 반환합니다.
- 브라우저에서 `http://127.0.0.1:8788/`에 접속하면 Zero-Build Studio 콘솔([studio-ui.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-ui.ts))이 열리며, 워크스페이스·레시피 작성(카드 1~2), 실시간 `data-procedure` SSE 로그·스트림 중단·JSON 복사(카드 3), 다단계 재기동 안전 HITL 승인 배너/재개(카드 4), 영속 SQLite 실행 이력 복구(카드 5, `GET /api/studio/runs`), Agent Catalog MCP/ACP 발견 및 DAG 청사진 실행(카드 6, `GET /api/studio/agents`)을 브라우저에서 직접 조작할 수 있습니다.

### 3.2 전체 HTTP / `UIMessageStream` SSE 엔드포인트

| 분류 | Method & Path | 설명 |
| :--- | :--- | :--- |
| **UI · 헬스** | `GET /` · `GET /api/studio/health` | Studio HTML 콘솔 · 엔진(`mastra+ai-sdk-v7`)/품질 정책/Langfuse/`persistentStorage`/`vaultEnabled`/활성 워크스페이스 조회 |
| **워크스페이스 · 카탈로그** | `GET /api/studio/workspaces` | 등록된 도메인 워크스페이스 메타데이터 목록 조회 |
| **워크스페이스 · 카탈로그** | `GET /api/studio/agents` | `agent-catalog` `md-meta`에서 동적 로드된 `AGENT-*`, `workspacePolicy`, `validationGates`, MCP 2026-07-28 · ACP v2 노출 바인딩 조회 (읽기 전용) |
| **워크스페이스 · 카탈로그** | `GET /api/studio/recipes?workspace=<id>` | 워크스페이스 레시피 카탈로그 및 Layer 1.5 수집 헤딩 조회 |
| **워크스페이스 · 카탈로그** | `GET /api/studio/graph?workspace=<id>` | `meta graph` 및 2계층 미싱링크 리포트 + Mermaid 조회 |
| **워크스페이스 · 카탈로그** | `GET /api/studio/prompts?workspace=<id>` | `core-md-meta-pack` 및 워크스페이스 상속 프롬프트 팩 조회 |
| **워크스페이스 · 카탈로그** | `GET /api/studio/procedures?workspace=<id>` | 등록된 `*.procedure.json` 청사진, Kahn 위상 계층(`topologicalStrata`), 검증 결과 조회 |
| **워크스페이스 · 카탈로그** | `GET /api/studio/slots?workspace=<id>&blueprintId=...&stageId=...&entityId=...` | `OpenSlotScanner` 오픈 슬롯 · `candidateTargets` · Axis A 소유 경로 스캔 |
| **무결성 · SSE 프록시** | `GET /api/studio/pins` | `novel-engine-ts` `registry.json`(13종) + `google-tools` `pin.json`(`65840c0`, 84/84) SHA-256 + BLAKE3 `transferSeal` 검증 |
| **무결성 · SSE 프록시** | `GET /api/studio/meeting-events/proxy?dashboardUrl=http://127.0.0.1:4173` | 루프백 전용 `meeting-cli dashboard` `/api/events` SSE 릴레이 (`UIMessageStream` 출력) |
| **스트리밍 실행** | `POST /api/studio/author/stream` | `authorDocument` Mastra `.dountil()` 5-게이트 작성 → HITL `suspend` 스트리밍 |
| **스트리밍 실행** | `POST /api/studio/recipes/stream` | `createRecipe` 마커 프로필 작성 → `sync-marker` 검증 → 샘플 스캐폴드 → HITL `suspend` 스트리밍 |
| **스트리밍 실행** | `POST /api/studio/procedures/run/stream` | 청사진 전체 DAG(`.then`/`.parallel`/`.branch` + 4대 트랜스포트) 스트리밍 실행 |
| **스트리밍 실행** | `POST /api/studio/stages/fill/stream` | `mode: "llm" \| "manual"` 단일 단계 슬롯 필링 스트리밍 |
| **실행 조회 · HITL 재개** | `GET /api/studio/runs` · `GET /api/studio/runs/:runId` | 4종 런타임(`author`, `recipe`, `procedure-stage`, `procedure-dag`) 및 `studioStorage`(`studio_runs`) 통합 조회 (재기동 후에도 `suspended`/`completed` 복원 조회) |
| **실행 조회 · HITL 재개** | `POST /api/studio/runs/:runId/resume` | 통합 HITL 재개 엔드포인트 (`authorDocument` · `createRecipe` · `procedure-stage` · `procedure-dag` 자동 라우팅, 재기동 복구, 스테이징 손실 검증 및 동시 중복 재개 `HTTP 409` 잠금 포함) |
| **실행 조회 · HITL 재개** | `POST /api/studio/procedures/runs/:runId/resume` | 일시 정지된 DAG HITL 단계 승인·반려 후 후속 단계 완료 및 원자적 커밋 (재기동 후 `studioStorage`에서 블루프린트·`preSuspendByStage` 복구 및 `SpecVault` `main` 병합 지원) |
| **실행 조회 · HITL 재개** | `POST /api/studio/stages/runs/:runId/resume` | 단일 단계 슬롯 필링 HITL 승인·반려 및 원자적 커밋 (재기동 복구 포함) |

### 3.3 영속 SQLite Storage & 재기동 안전 HITL (구현·검증 완료)

1. **Two-Store Locking 영속 아키텍처 ([studio-storage.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-storage.ts))**:
   - `--storage-path`를 생략하거나 `':memory:'`로 지정하면 `InMemoryStore` + 메모리 `Map`(`isPersistent: false`)으로 기동합니다.
   - `--storage-path <abs-or-rel-db-path>`를 지정하면 **이중 저장소 잠금 규칙(Zero `SQLITE_BUSY`)**에 따라 저장소를 분리합니다:
     - Mastra 워크플로/메모리 상태(`MastraCompositeStore`): `@mastra/libsql@^1.34.0` `LibSQLStore`가 `file:<absPath>`를 단독 점유합니다(`@libsql/client` 직접 임포트 금지).
     - Studio 실행 인덱스(`studio_runs` 테이블): Node 26 내장 `node:sqlite`(`DatabaseSync`)가 전용 동반 파일 `<absPath>.studio.db`(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;`)로 관리합니다.
   - 두 엔진이 동일한 `.db` 파일을 동시에 열지 않으므로 경합 잠금(`SQLITE_BUSY`) 없이 모든 4종 런타임(`author`, `recipe`, `procedure-stage`, `procedure-dag`)의 상태·스냅샷이 영속화됩니다.
2. **서버 재기동 후 HITL 복구 절차 (`GET /api/studio/runs/:runId` → `POST .../resume`)**:
   - 서버가 `suspended` 상태에서 종료되더라도 `isPersistent: true`일 때는 `dispose()`가 미완료 `suspended` 실행의 `tempRoot`/`stagedDir`을 삭제하지 않고 보존합니다.
   - 동일 `--storage-path`(및 필요 시 `--vault-dir`)로 Studio를 재기동하면 `GET /api/studio/runs/:runId`에서 `status: "suspended"`와 `suspendPayload`가 즉시 조회됩니다.
   - `POST /api/studio/procedures/runs/:runId/resume` 호출 시 `ProcedureDagRuntime.resumeProcedureDag(runId, resumeData, serviceOverrides?)`가 `studioStorage`에서 블루프린트, `suspendedStepPath`, `preSuspendByStage` 캐시를 재수화하고 `resumeData.commitToTarget ?? state.commitToTarget`을 전파해 후속 단계 완료 및 `SpecVault` `main` 2-부모 병합 커밋을 완결합니다.
   - 재기동 후 후속 단계가 외부 트랜스포트 브리지(`agent-delegate`, `cli-json-step`, `mcp-agent-step`, `pm-dispatch-eval`)를 실행해야 할 경우 `ProcedureDagRuntimeConfig` 또는 `resumeProcedureDag(..., serviceOverrides)`에 `agentBridge`, `cliBinaryPaths`, `mcpServerPaths`, `pmBridge`, `pmProducer`, `vault`를 주입합니다([studio-persistence-hitl.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/studio-persistence-hitl.test.ts) 검증 완료).
3. **커스텀 도메인 워크스페이스 추가**: 기본 내장 워크스페이스는 `spec-ops`, `evidence-flow-graph`, `character-bible`, `agent-catalog`이며, 외부 도메인은 `createSpecOpsStudioRuntime({ workspaceDirs: { 'my-domain': '/abs/path' } })`로 등록하면 Studio·SlotFiller·DAG 런타임 전체에 자동 전파됩니다.

---

## 4. Spec Vault 원격 동기화 서버 운영

```bash
# 1. 원격 볼트 초기화 & HTTP 서버 기동 (포트 8789)
export VAULT_TOKEN="<strong-random-token>"
node packages/authoring-kit/dist/cli/index.js vault init --workspace /path/to/remote-vault --json
node packages/authoring-kit/dist/cli/index.js vault serve \
  --vault-dir /path/to/remote-vault/.spec-vault \
  --host 127.0.0.1 --port 8789 --auth-env VAULT_TOKEN

# 헬스체크 (--auth-env 설정 시 /v1/vault/health 포함 모든 엔드포인트에 Bearer 헤더 필요)
curl -s -H "Authorization: Bearer $VAULT_TOKEN" http://127.0.0.1:8789/v1/vault/health

# 2. 도메인 워크스페이스에 원격 등록 (push-on-commit: 오프라인 시 deferred-offline)
node packages/authoring-kit/dist/cli/index.js vault init --workspace examples/authoring-oa-sdk/character-bible --json
node packages/authoring-kit/dist/cli/index.js vault remote add \
  --workspace examples/authoring-oa-sdk/character-bible \
  --name origin --kind http --endpoint http://127.0.0.1:8789 \
  --sync-mode push-on-commit --auth-env VAULT_TOKEN --json

# 3. 정기 무결성 검증 & 미도달 폐기 draft GC
node packages/authoring-kit/dist/cli/index.js vault verify --workspace examples/authoring-oa-sdk/character-bible --json
node packages/authoring-kit/dist/cli/index.js vault gc --workspace examples/authoring-oa-sdk/character-bible --apply --json
```

- **보안·프로토콜 경계 (TS · Rust 공통)**: `--auth-env <ENV>` 지정 시 환경변수가 비어 있거나 미설정이면 서버가 **fail-closed로 즉시 기동 실패**하며, Bearer 토큰은 상수 시간(constant-time)으로 비교합니다. 요청 본문은 128 MiB 초과 시 `HTTP 413 PAYLOAD_TOO_LARGE`, `blobs/has`의 `digests` 배열은 10,000건 초과 시 `HTTP 400`, 비정상 `refName`(경로 탈출·제어문자) 및 `COMMIT_ID_MISMATCH`는 fail-closed로 거부하며, 다중 부모 커밋 푸시는 위상 정렬 순서로 안전하게 전송됩니다. SQLite 연결은 `PRAGMA busy_timeout=5000`을 선행 설정합니다.
- **Cloudflare Workers / Durable Objects 배포**: `@oa-sdk/authoring-kit/vault-edge`의 `createCloudflareDurableObjectVault` / `createCloudflareVaultWorker`로 Node 프로세스 없이 동일 `spec-vault-sync/v1` 서버를 엣지에 배포할 수 있습니다([Spec Vault 가이드 6절](./spec-vault-vcs.md#6-3-런타임-이식-포트--bun-graph-db-시맨틱-그래프-투영)). 운영 시 `VAULT_TOKEN` 미설정이면 `HTTP 503` fail-closed로 차단되며, 인증 실패 요청은 Durable Object 라우팅 전에 차단되고 R2 객체는 테넌트별 프리픽스로 격리됩니다.
- **Rust 서버 전환 & 팩파일 백업**: 동시 푸시 부하가 크거나 `zstd` 바이너리 백업(`spec-vault pack`/`unpack`, 메타 64 MiB·블롭 128 MiB OOM 상한 적용)이 필요할 때는 동일 `.spec-vault/`에 대해 `spec-vault serve --port 8789`로 대체합니다.

---

## 5. MCP 2026-07-28 게이트웨이 (`MastraAgentCatalogMcpServer`) & ACP v2 STDIO 어댑터 (`acp-v2-adapter`)

### 5.1 `MastraAgentCatalogMcpServer` (Streamable HTTP / STDIO)

[mastra-mcp-gateway.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-mcp-gateway.ts)는 `agent-catalog/docs/*.md`의 `service-exposure`(`EXP-*`, `mcpEnabled: true`) 계약을 읽어 Mastra `@mastra/core/mcp` `MCPServerBase`(`mcpVersion: 2`, `protocolVersion: '2026-07-28'`)로 노출합니다. 레거시 `startSSE`는 구현하지 않으며 거부합니다.

- **노출 도구**: `list_agents` · `get_agent` · `call_agent` 및 Bound `WF-*` 레코드의 `featuredMcpTool`(예: `run_architecture_review`).
- **독립 CLI 기동 ([mastra-mcp-cli.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-mcp-cli.ts))**: Streamable HTTP 서버는 4 MiB 요청 본문 상한(`HTTP 413`), IPv6 리터럴(`[::1]`) URL 포맷, 미지원 플래그 fail-closed 및 `SIGINT`/`SIGTERM` 안전 종료를 지원합니다.
  ```bash
  cd examples/authoring-oa-sdk/spec-ops-agent-evals

  # 도움말 확인
  pnpm run mcp:serve -- --help

  # STDIO 모드 (MCP 클라이언트 서브프로세스 연동)
  pnpm run mcp:serve -- --catalog-dir ../agent-catalog

  # Streamable HTTP 모드 (포트 8790)
  pnpm run mcp:serve:http -- --host 127.0.0.1 --port 8790 --http-path /mcp
  ```
- **프로그래매틱 Streamable HTTP 기동 (`port: 0` 권장)**:
  ```ts
  import { loadMastraMcpGateway, startMastraMcpHttpServer } from './src/mastra-mcp-gateway.js'

  const gateway = await loadMastraMcpGateway({
    catalogDir: '../agent-catalog',
    model, // 또는 modelByAgentId
  })
  const mcpServer = await startMastraMcpHttpServer({
    gateway,
    host: '127.0.0.1',
    port: 0,
    httpPath: '/mcp',
  })
  // mcpServer.endpointUrl -> http://127.0.0.1:<port>/mcp
  ```
- **STDIO 기동**:
  ```ts
  import { loadMastraMcpGateway, startMastraMcpStdioServer } from './src/mastra-mcp-gateway.js'

  const gateway = await loadMastraMcpGateway({ catalogDir: '../agent-catalog', model })
  const stdioTransport = await startMastraMcpStdioServer({ gateway })
  ```

### 5.2 `acp-v2-adapter` STDIO 서버 ([cli.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-v2-adapter/cli.ts))

`@mastra/acp@^0.4.5` (`AcpAgent`) 또는 표준 JSON-RPC 2.0 ACP v2 클라이언트가 서브프로세스로 스폰하는 STDIO NDJSON 서버입니다. **표준 출력(`stdout`)은 순수 NDJSON 프레임만 전송**하며 모든 진단 로그는 `stderr`로만 기록합니다.

```bash
cd examples/authoring-oa-sdk/spec-ops-agent-evals

# 0. 도움말 확인 (미지원 플래그 전달 시 fail-closed 종료)
pnpm run acp:serve -- --help

# 1. 라이브 OpenAI 모델 연결 + 영속 LibSQLStore 스레드 저장 기동
pnpm run acp:serve -- \
  --catalog-dir ../agent-catalog \
  --agent-id AGENT-ARCHITECTURE-REVIEWER \
  --storage-path .studio/acp-threads.db

# 2. 오프라인 결정적 검증 모드 (--mock-mode / OA_ACP_V2_MOCK_MODE)
pnpm run acp:serve -- \
  --catalog-dir ../agent-catalog \
  --agent-id AGENT-ARCHITECTURE-REVIEWER \
  --mock-mode permission-then-review
```

| CLI 플래그 / 환경변수 | 기본값 | 설명 |
| :--- | :--- | :--- |
| `-h`, `--help` | — | 사용법·플래그 목록 출력 후 정상 종료(exit `0`); 미지원 플래그는 fail-closed 오류 종료(exit `1`), stdin EOF 시 진행 중인 JSON-RPC 프레임을 모두 드레인한 뒤 안전 종료 |
| `--catalog-dir <path>` (`AGENT_CATALOG_DIR`) | 내장 `agent-catalog` 경로 | `md-meta` 에이전트 카탈로그 디렉터리 지정 |
| `--agent-id <id>` | 첫 활성 `acp.enabled` 바인딩 | `session/new`에서 `agentId` 생략 시 사용할 기본 에이전트 |
| `--storage-path <path>` | `InMemoryStore` (`:memory:`) | 지정 시 `@mastra/libsql` `LibSQLStore`(`file:<absPath>`)로 스레드 메시지 영속화 |
| `--mock-mode <mode>` (`OA_ACP_V2_MOCK_MODE`) | 미설정(라이브 모델) | 오프라인 `MockLanguageModelV3` 모드: `valid-review` \| `permission-then-review` \| `invalid-review` \| `mutate-attempt` |
