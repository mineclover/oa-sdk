# Spec Vault & Version Control (`@oa-sdk/authoring-kit/vault`)

`@oa-sdk/authoring-kit/vault`는 **Local-First Root(`.spec-vault/`)** 와 **동시 원격 동기화(`spec-vault-sync/v1`)** 를 통합한 TypeSpec(`.tsp`)·`md-meta` 전용 Content-Addressed 버전 관리 시스템입니다.

- 표준 운영 가이드: [Authoring Kit 표준 가이드](./authoring-kit-standard.md)
- 4단계 `.tsp` 컴파일러 가이드: [TypeSpec Authoring Compiler](./typespec-authoring-compiler.md)
- 라이브러리 엔트리포인트: [Library Entrypoints](./library-entrypoints.md)
- 패키지 문서: [authoring-kit README](../../packages/authoring-kit/README.md)

---

## 1. 독립 로컬 검증 계층 (`workspace-scan/v1`) & Local-First Root (`.spec-vault/`) 구조

해시 계약(`hash-spec/v1`)은 DB 전용 식별자가 아니라 **로컬 워킹트리 무결성 검증과 증분 변경 감지**를 위한 계약입니다. [`@oa-sdk/authoring-kit/scanner`](../../packages/authoring-kit/src/scanner.ts) (순수 코어는 [`scanner-core.ts`](../../packages/authoring-kit/src/scanner-core.ts))와 Rust [`scanner.rs`](../../crates/spec-vault-rs/src/scanner.rs)가 `.spec-vault` 없이도 단독 동작하며, `SpecVaultManager`가 이 스캐너를 그대로 재사용합니다.

- **독립 로컬 스캔 (`workspace-scan/v1`)**: `scanWorkspace`는 `.vaultignore`(글롭 · 디렉터리 패턴 · `!` 부정 규칙 · `#` 주석)와 `--include`/`--exclude` 필터를 적용해 `BLAKE3` 파일 다이제스트, 마크다운 섹션 `RapidHash V3`(`rh3:`), 정규화 `treeDigest` 매니페스트를 산출합니다. `cachePath`가 지정된 경우에만 `stat(mtimeMs, size)` 증분 캐시(`workspace-scan-cache/v1`)를 기록·재사용합니다.
- **무결성 검증 (`verifyWorkspaceAgainstManifest`)**: 변조 탐지 시에는 항상 `noCache: true`로 동작하여 파일 크기와 `mtime`이 동일한 바이트 변조까지 `DIGEST_MISMATCH` · `DOC_SEAL_MISMATCH` · `SECTION_HASH_MISMATCH`로 적발합니다.
- **섹션 단위 증분 타깃 (`diffWorkspaceScans`)**: 변경된 마크다운 섹션 ID와 `rh3:` 해시만 `changedSectionTargets`로 추출합니다.

로컬 워크스페이스를 루트 정본(Local-First Root)으로 삼아 외부 DB/데몬 없이도 즉시 동작합니다.

- **CAS 블롭 저장소 (`objects/b3/<2>/<64>`)**: 모든 파일(`.tsp`, `.md`, `.json`, 산출물)과 스냅샷 IR(`authoring-tsp-ir/v1`)은 섹션 6.4 unkeyed **BLAKE3 (`b3:<64-hex>`)** 로 콘텐츠 주소 지정 및 원자적 임시 파일 치환 저장됩니다.
- **내장 SQLite 인덱스 (`vault.sqlite`)**: Node 26 내장 `node:sqlite` (`DatabaseSync` WAL 모드)로 `commits`, `commit_files`, `section_index`, `refs`, `meta`를 관리합니다.
- **섹션 단위 RapidHash V3 인덱싱**: 마크다운 문서의 헤딩(`# .. ####`)마다 `rh3:<16-hex>` 해시와 줄/바이트 오프셋을 `section_index`에 색인하여 `findSectionsByHash` 역추적 및 단일 섹션 체리픽 복원(`restoreSnapshot({ ref, filePath, sectionId })`)을 지원합니다.
- **설정 파일 (`config.json`, `spec-vault-config/v1`)**: `vaultId`, `defaultBranch`, 원격 저장소 목록(`remotes[]`)과 동기화 정책을 보관합니다.

---

## 2. 동시 원격 동기화 프로토콜 (`spec-vault-sync/v1`)

원격 사용을 1급 시민으로 지원하며 Web Standard `Request`/`Response` 핸들러(`createSpecVaultHttpHandler`)를 통해 Node HTTP 서버(`createSpecVaultNodeServer`), Cloudflare Workers(+ D1/R2), Hono 등에 동일하게 배포할 수 있습니다.

### 원격 동기화 모드

| 모드 (`syncMode`) | 동작 | 네트워크 단절 시 처리 |
|---|---|---|
| `manual` | 명시적 `push` / `fetch` / `pull` / `sync` 실행 시에만 동기화 | 로컬 커밋 정상 완료 |
| `push-on-commit` | 커밋(`commitWorkspace` / `promoteRef`) 직후 자동으로 누락 블롭·커밋·CAS ref 푸시 | `VaultRemoteUnavailableError` 포착 후 `deferred-offline` 반환(재연결 시 `sync()`로 수렴) |
| `mirror` | 커밋마다 원격과 동시 CAS 일치 강제 | 오프라인 또는 `CONFLICT_DIVERGED_REF` 시 fail-closed 에러 |

### HTTP 엔드포인트 (`spec-vault-sync/v1`)

- `GET /v1/vault/health` — 프로토콜 버전 및 ref 수 조회
- `GET /v1/vault/refs`, `GET /v1/vault/refs/:name` — 브랜치·태그 조회 (`heads/...`, `tags/...` URL 인코딩)
- `POST /v1/vault/refs/:name` — Optimistic CAS(`expectedCommitId`) ref 갱신 (불일치 시 HTTP `409 Conflict`, `CAS_MISMATCH`)
- `POST /v1/vault/objects/missing` — 중복 전송 방지를 위한 미보유 `b3:` 다이제스트 협상
- `PUT /v1/vault/objects/:digest`, `GET /v1/vault/objects/:digest` — BLAKE3 무결성 검증 기반 블롭 업로드/다운로드
- `POST /v1/vault/commits`, `GET /v1/vault/commits/:id`, `GET /v1/vault/commits/:id/ancestors` — 커밋 그래프 교환

동시 두 워크스페이스가 동일 브랜치를 분기 수정한 경우 원격 Ref CAS가 fail-closed (`status: 'conflict'`, HTTP `409`, `CONFLICT_DIVERGED_REF`)로 방어하여 어느 쪽 작업도 덮어쓰지 않습니다.

---

## 3. `.tsp` 의미론적 Diff & 호환성 게이트

`diffAuthoringSpecIr(baseIr, nextIr)`는 두 커밋의 `AuthoringSpecIr` 스냅샷을 비교해 변경 사항을 분류합니다.

- **Breaking (`recommendedBump: 'major'`)**: `MODEL_REMOVED`, `RECIPE_REMOVED`, `FIELD_REMOVED`, `REQUIRED_FIELD_ADDED`, `FIELD_MADE_REQUIRED`, `FIELD_TYPE_CHANGED`, `ENUM_VALUE_REMOVED`, `PATTERN_CHANGED`, `PROSE_SLOT_REMOVED`, `PROSE_SLOT_MADE_REQUIRED`, `REF_TARGET_REMOVED`, `ROLE_CHANGED`
- **Additive (`recommendedBump: 'minor'`)**: `MODEL_ADDED`, `RECIPE_ADDED`, `FIELD_ADDED`, `ENUM_VALUE_ADDED`, `PROSE_SLOT_ADDED`, `REF_TARGET_ADDED`
- **Non-Breaking (`recommendedBump: 'patch'`)**: `FIELD_MADE_OPTIONAL`, `PROSE_SLOT_MADE_OPTIONAL`

`commitWorkspace({ tspEntrypoint, rejectBreaking: true })` (또는 CLI `--reject-breaking`)는 직전 커밋 IR 대비 Breaking 변경이 1건 이상 감지되면 커밋과 원격 푸시를 차단합니다.

---

## 4. `ProcedureDagRuntime` HITL & Langfuse 추적 통합

`ProcedureDagRuntime`에 `vault`, `vaultBranch`, `vaultTspEntrypoint`를 연결하면:

1. **HITL 일시 정지 (`suspend`) 시**: 격리 스테이징 디렉터리(`stagedDir`)를 자동으로 `draft/<runId>` 브랜치(`source: 'hitl-draft'`)에 커밋하고 원격(`push-on-commit`/`mirror`)에 동기화합니다.
2. **승인 완료 (`finalizeDagStep`) 시**: 대상 브랜치(`main` 등)에 커밋하면서 직전 `main`과 `draft/<runId>`를 2개 부모로 병합하고, `runId`, `langfuseTraceId`, `.tsp` `irHash` 출처(provenance)를 기록한 뒤 원격에 동시 푸시합니다.
3. **가비지 컬렉션 (`gc`)**: `heads/draft/rejected-...`처럼 폐기되어 어떤 Ref에서도 도달 불가능한 미승인 초안 커밋과 CAS 블롭은 `gc({ dryRun: false })`로 안전하게 회수합니다.

---

## 5. `oa-authoring vault` CLI 명령 요약

```bash
# 초기화 · 커밋 · 상태 · 이력 · Diff
oa-authoring vault init     --workspace <dir> [--branch main] [--json]
oa-authoring vault commit   --workspace <dir> --message "<msg>" [--entry tsp/main.tsp] [--reject-breaking] [--tag v1.0.0] [--json]
oa-authoring vault status   --workspace <dir> [--json]
oa-authoring vault log      --workspace <dir> [--branch main] [--limit 20] [--json]
oa-authoring vault diff     --workspace <dir> --base v1.0.0 --target HEAD [--json]

# 브랜치 · 태그 · HITL 승격 · 파일/단일 섹션 복원
oa-authoring vault branch   --workspace <dir> --name feature/x [--from main] [--json]
oa-authoring vault checkout --workspace <dir> --branch feature/x [--restore] [--json]
oa-authoring vault tag      --workspace <dir> --name v1.0.0 [--target HEAD] [--json]
oa-authoring vault promote  --workspace <dir> --from draft/<runId> --to main --message "<msg>" [--json]
oa-authoring vault restore  --workspace <dir> --ref v1.0.0 [--file docs/a.md --section sec_02-alpha] [--clean] [--json]

# 원격 저장소 등록 · 동기화 · 무결성 검증 · GC · 그래프 영향도 · 자체 HTTP 서버
oa-authoring vault remote add --workspace <dir> --name origin --kind <http|local-dir> --endpoint <url|dir> --sync-mode push-on-commit [--auth-env VAULT_TOKEN] [--json]
oa-authoring vault push     --workspace <dir> [--remote origin] [--branch main] [--json]
oa-authoring vault fetch    --workspace <dir> [--remote origin] [--json]
oa-authoring vault pull     --workspace <dir> [--remote origin] [--json]
oa-authoring vault sync     --workspace <dir> [--remote origin] [--json]
oa-authoring vault graph    --workspace <dir> [--ref HEAD] [--impact <nodeId>] [--json]
oa-authoring vault verify   --workspace <dir> [--json]
oa-authoring vault gc       --workspace <dir> [--apply] [--json]
oa-authoring vault serve    --vault-dir <dir> [--host 127.0.0.1] [--port 8788] [--auth-env VAULT_TOKEN]
```

---

## 6. 3-런타임 이식 포트 & `bun-graph-db` 시맨틱 그래프 투영

`references/bun-graph-db`의 SQLite/Snapshot 이식 패턴을 도입해 `node:*` 의존성 0개인 포터블 계층([storage-ports.ts](../../packages/authoring-kit/src/vault/storage-ports.ts), [portable-store.ts](../../packages/authoring-kit/src/vault/portable-store.ts))과 시맨틱 그래프 투영 엔진([graph-projection.ts](../../packages/authoring-kit/src/vault/graph-projection.ts))을 제공합니다.

- **3-런타임 저장소 포트 (`@oa-sdk/authoring-kit/vault-edge`: 제로 `node:*` · 제로 `Buffer`)**:
  - 브라우저 WASM / 경량 Cloudflare Workers 전용으로 노드 내장 모듈(`node:*`, `Buffer`)이 완전히 분리된 `./vault-edge` 엔트리포인트를 제공합니다.
  - **Node 26 로컬**: `NodeVaultSqliteDatabase`(`node:sqlite`) + `FsVaultBlobStorage`(`objects/b3/<2>/<64>`)
  - **Cloudflare Durable Objects + R2**: `DoVaultSqliteDatabase`(DO 90-바인드 청킹·`transactionSync`) + `R2VaultBlobStorage` 또는 단일-DB `SqliteTableVaultBlobStorage` → `createCloudflareDurableObjectVault`, `createCloudflareVaultWorker`(`X-Vault-Key` 라우팅)
  - **Browser WASM (`sql.js`)**: `WebVaultSqliteDatabase` + `SqliteTableVaultBlobStorage`
  - **보안 & 정규화 무결성**: 모든 파일 경로는 `assertSafeVaultRelPath`로 경로 탈출(`..`, `\`, 절대경로, NUL)을 차단하고, `computeVaultTreeDigest`·`computeVaultCommitId`는 키 알파벳순 정규화 JSON + unkeyed BLAKE3로 TypeScript와 Rust 간 100% 동일한 `commitId`/`treeDigest`를 보장합니다.
- **시맨틱 그래프 투영 & 역방향 영향도 분석**:
  - `projectVaultToSemanticGraph({ commit, ir, fileContents })`: 커밋·파일·마크다운 섹션(`rh3:`)과 `AuthoringSpecIr` 모델·필드·레시피·산문 슬롯·관계를 통합 그래프로 투영
  - `analyzeVaultImpact(projection, targetNodeId)`: 역방향 BFS로 특정 모델/필드 변경의 영향을 받는 레시피·문서·섹션을 탐색하고 Tarjan SCC 순환을 검출
  - `syncVaultProjectionToGraphDb(graphDb, projection)`: `bun-graph-db` `HeadlessGraphDb` 인스턴스에 멱등적으로 노드·관계(`relation_types`)를 적재해 BFS/SCC/검색 UI·MCP와 연동

---

## 7. Rust 고성능 Data-Plane (`crates/spec-vault-rs`)

대용량 에셋 해싱, `zstd` 팩파일 아카이브, 멀티 에이전트 동시 `axum` 서버, 초저지연 STDIO MCP 데몬이 필요한 경우 [spec-vault-rs README](../../crates/spec-vault-rs/README.md)를 사용할 수 있습니다.

- Stage-1 TypeSpec 프론트엔드는 공식 `@typespec/compiler` 정합성을 위해 TypeScript로 유지하고, `authoring-tsp-ir/v1` JSON 및 `spec-vault-sync/v1` HTTP 프로토콜과 `.spec-vault/vault.sqlite` + `objects/b3/` 온디스크 포맷을 **100% 비트 일치(unkeyed BLAKE3 + NFC RapidHash V3)** 로 공유합니다.
- TS 클라이언트 ↔ Rust `axum` 서버(`spec-vault serve`), Rust CLI(`spec-vault push`) ↔ TS/Cloudflare DO 서버 양방향 동기화 및 `spec-vault pack`/`unpack`·`spec-vault mcp`가 상호 운용됩니다.
