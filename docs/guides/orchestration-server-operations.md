# 오케스트레이션 서버 기동 & 운영 가이드

Studio 오케스트레이션 서버, Spec Vault 원격 동기화 서버(TypeScript / Rust / Cloudflare DO), Meeting SSE 프록시, STDIO MCP 서버의 **환경 변수 설정, 포트 배치, 기동 명령, 전체 HTTP/SSE API, 상태 영속화 운영 규약**을 정의하는 서버 운영 정본입니다.

- 시스템 구조 · 의존성 경계: [오케스트레이션 시스템 아키텍처](./orchestration-architecture.md)
- 에이전트 실행 · HITL · DAG 운영: [오케스트레이션 에이전트 운영 가이드](./orchestration-agent-operations.md)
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
| **Studio 오케스트레이션 서버** | Mastra 워크플로·DAG 실행, AI SDK v7 `UIMessageStream` SSE, HITL 승인 UI/API, 핀 검증, Meeting SSE 프록시 | `127.0.0.1:8788` (CLI `--port` 지원) | **`8788`** | `cd examples/authoring-oa-sdk/spec-ops-agent-evals && pnpm run studio:serve -- --port 8788` |
| **Spec Vault HTTP 서버 (TS)** | `.spec-vault` 원격 동기화 서버(`spec-vault-sync/v1`, CAS Ref + BLAKE3 블롭) | `127.0.0.1:8788` (`--host`, `--port`, `--auth-env`) | **`8789`** | `node packages/authoring-kit/dist/cli/index.js vault serve --vault-dir <dir>/.spec-vault --host 127.0.0.1 --port 8789 --auth-env VAULT_TOKEN` |
| **Spec Vault HTTP 서버 (Rust 대안)** | 고동시성 `axum` 무잠금 블롭 서버 (TS와 100% 프로토콜 호환) | `127.0.0.1:8788` | **`8789`** (TS 대체) | `crates/spec-vault-rs/target/debug/spec-vault serve --vault-dir <dir>/.spec-vault --host 127.0.0.1 --port 8789 --json` |
| **Meeting Dashboard SSE 업스트림** | Studio `/api/studio/meeting-events/proxy`가 릴레이하는 루프백 SSE 원본 | `http://127.0.0.1:4173` | **`4173`** | 외부 `meeting-cli dashboard` 실행 (비루프백 URL은 HTTP `400` 차단) |
| **STDIO MCP 서버** | `novel-mcp` · `writing-mcp` · `meeting-mcp` · `spec-vault mcp` | 없음 (STDIO) | — | DAG `mcp-agent-step`이 단계별 격리 기동/종료, 또는 `spec-vault mcp --workspace <dir>` |

---

## 3. Studio 오케스트레이션 서버 운영

### 3.1 기동 및 헬스체크

```bash
# 포트 점유 사전 확인 (8788/8789가 이미 사용 중이면 빈 포트 지정)
lsof -iTCP:8788,8789 -sTCP:LISTEN || echo "8788/8789 free"

cd examples/authoring-oa-sdk/spec-ops-agent-evals
pnpm run studio:serve -- --port 8788
# [studio] Listening on http://127.0.0.1:8788 (langfuse=true, modelPolicy=cost-first)

# 상태 · 등록 워크스페이스 · 업스트림 핀 확인
curl -s http://127.0.0.1:8788/api/studio/health
curl -s http://127.0.0.1:8788/api/studio/workspaces
curl -s http://127.0.0.1:8788/api/studio/pins
```

- 브라우저에서 `http://127.0.0.1:8788/`에 접속하면 Zero-Build Studio 콘솔([studio-ui.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-ui.ts))이 열리며, `GET /api/studio/workspaces`로 등록된 워크스페이스(`spec-ops`, `evidence-flow-graph`, `character-bible`, 커스텀)를 자동 로드합니다.

### 3.2 전체 HTTP / `UIMessageStream` SSE 엔드포인트

| 분류 | Method & Path | 설명 |
| :--- | :--- | :--- |
| **UI · 헬스** | `GET /` · `GET /api/studio/health` | Studio HTML 콘솔 · 엔진(`mastra+ai-sdk-v7`)/품질 정책/Langfuse/활성 워크스페이스 조회 |
| **워크스페이스 · 카탈로그** | `GET /api/studio/workspaces` | 등록된 도메인 워크스페이스 메타데이터 목록 조회 |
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
| **실행 조회 · HITL 재개** | `GET /api/studio/runs` · `GET /api/studio/runs/:runId` | 실행 목록 및 상세(`suspendPayload`, `finalResult`) 조회 |
| **실행 조회 · HITL 재개** | `POST /api/studio/runs/:runId/resume` | `authorDocument` / `createRecipe` HITL 승인·반려(`{ approved, commitToTarget, reviewerNote }`) |
| **실행 조회 · HITL 재개** | `POST /api/studio/procedures/runs/:runId/resume` | 일시 정지된 DAG HITL 단계 승인·반려 후 후속 단계 완료 및 원자적 커밋 |
| **실행 조회 · HITL 재개** | `POST /api/studio/stages/runs/:runId/resume` | 단일 단계 슬롯 필링 HITL 승인·반려 및 원자적 커밋 |

### 3.3 운영 제약 및 영속화 전략

1. **`InMemoryStore` 휘발성**: CLI 직접 기동 시 Mastra 런 상태는 메모리에 보관되므로 **서버 재기동 시 미승인 `runId` 핸들이 소실됩니다(`404 Run not found`).** 장시간 대기하는 HITL 초안은 `ProcedureDagRuntime`에 `vault: SpecVaultManager`를 연결해 `suspend` 시 `draft/<runId>` 브랜치로 자동 체크포인트 커밋하세요.
2. **커스텀 도메인 워크스페이스 추가**: 기본 내장 워크스페이스는 `spec-ops`, `evidence-flow-graph`, `character-bible` 3종이며, 외부 도메인은 `createSpecOpsStudioRuntime({ workspaceDirs: { 'my-domain': '/abs/path' } })`로 등록하면 Studio·SlotFiller·DAG 런타임 전체에 자동 전파됩니다.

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

- **Cloudflare Workers / Durable Objects 배포**: `@oa-sdk/authoring-kit/vault-edge`의 `createCloudflareDurableObjectVault` / `createCloudflareVaultWorker`로 Node 프로세스 없이 동일 `spec-vault-sync/v1` 서버를 엣지에 배포할 수 있습니다([Spec Vault 가이드 6절](./spec-vault-vcs.md#6-3-런타임-이식-포트--bun-graph-db-시맨틱-그래프-투영)).
- **Rust 서버 전환 & 팩파일 백업**: 동시 푸시 부하가 크거나 `zstd` 바이너리 백업(`spec-vault pack`/`unpack`)이 필요할 때는 동일 `.spec-vault/`에 대해 `spec-vault serve --port 8789`로 대체합니다.
