# Authoring Kit · TypeSpec 컴파일러 · Workspace Scanner · Spec Vault 구현 관리 원장

이 문서는 `@oa-sdk/authoring-kit`(TypeScript Control-Plane + 순수 Edge `./vault-edge` + 독립 로컬 스캐너 `./scanner`), `crates/spec-vault-rs`(Rust Data-Plane), 그리고 `examples/authoring-oa-sdk/spec-ops-agent-evals`(오케스트레이션·평가 하네스)의 **구현 아키텍처, 인터페이스 규격, 보안·결정론 불변식, 검증 매트릭스, 변경 관리 절차**를 통합 추적하는 단일 구현 관리 SSOT입니다.

- API 전체 심볼 정본: [API Index](./api-index.md#authoring-kit-oa-sdkauthoring-kit)
- 패키지 진입점 지도: [라이브러리 진입점 지도](../guides/library-entrypoints.md)
- 표준 작성 가이드·절차 규격: [Authoring Kit 표준 가이드](../guides/authoring-kit-standard.md)
- `.tsp` 컴파일러 아키텍처: [TypeSpec Authoring Compiler](../guides/typespec-authoring-compiler.md)
- Spec Vault & 로컬 검증 스캐너 가이드: [Spec Vault & Version Control](../guides/spec-vault-vcs.md)
- AOP 횡단 관심사 · 멀티서피스 인증 & 게이트웨이: [설계 원리 정본](../concepts/auth-gateway-principles.md) · [AOP 인증 & 조합형 게이트웨이 가이드](../guides/orchestration-auth-and-gateway.md)
- Rust Data-Plane 문서: [spec-vault-rs README](../../crates/spec-vault-rs/README.md)

---

## 1. 시스템 경계 및 디렉터리 맵

| 계층 | 위치 | 소유 책임 | 비고 |
|---|---|---|---|
| **Standalone Auth & AOP Gateway** | [packages/auth-gateway](../../packages/auth-gateway/README.md) (`@oa-sdk/auth-gateway`) | 순수 Web Standard AOP 커널(`./aop`), `qa-sdk` 좌표 비트맵(`./coord-index`), 서명 매트릭스(`./matrix`), 2-Pass FSM & `#20` 관측(`./fsm`), Edge 가드(`./edge-guard`), 멀티서피스 인증(`./auth`) · 조합형 게이트웨이(`./gateway`, `./edge`, `./node`) | `zod` 단독 (`./aop`·`./coord-index`·`./matrix`·`./fsm`·`./edge-guard`는 0 deps), `@oa-sdk/authoring-kit` 완전 비의존 |
| **TS Control-Plane & Compiler** | [packages/authoring-kit](../../packages/authoring-kit/README.md) | `md-meta` 가이드 · 프롬프트 팩 · 청사진 DAG · GPT-6 라우팅 · 4단계 `.tsp` 컴파일러 · Node CLI (`oa-authoring`) | `@oa-sdk/auth-gateway` + `@oa-sdk/codegen` + `zod` v4 |
| **Pure Edge Runtime & Quarantined Compat Shims** | [`src/vault/edge.ts`](../../packages/authoring-kit/src/vault/edge.ts) (`./vault-edge`) · [`src/compat/auth-gateway/`](../../packages/authoring-kit/src/compat/auth-gateway/README.md) (`./aop`, `./auth-edge` `[COMPAT:AUTH-GATEWAY]`) | `node:*` / `Buffer` 0건 자체 인라인 순수 Web Standard 번들 (Workers DO/R2 / WASM Vault + 제거 가능한 `@oa-sdk/auth-gateway` 격리 호환 심) | `tsup.config.ts` `noExternal: ['@oa-sdk/auth-gateway']`, 내부 모듈 역의존 0건 |
| **Local Verification Scanner** | [`src/scanner-core.ts`](../../packages/authoring-kit/src/scanner-core.ts) / [`src/scanner.ts`](../../packages/authoring-kit/src/scanner.ts) | `.spec-vault` 비의존 `workspace-scan/v1` 로컬 무결성·증분 변경 스캐너 | `SpecVaultManager`가 재사용 |
| **Rust High-Performance Data-Plane** | [crates/spec-vault-rs](../../crates/spec-vault-rs/README.md) | `rayon` 병렬 스캔 · `rusqlite` WAL · `SVPK01\0\0` `zstd` 팩 · `axum` 서버 (`rustls-tls`) · STDIO MCP · 무의존 `auth.rs` (`oa1.*` HMAC-SHA256) | CLI 바이너리 `spec-vault` |
| **Orchestration & Eval Harness** | [examples/authoring-oa-sdk](../../examples/authoring-oa-sdk/README.md) | Mastra DAG · LangGraph · Vercel AI SDK v7 · Studio API · OpenAI GPT-6 `/v1/responses` 벤치마크 | `examples/authoring-oa-sdk/spec-ops-agent-evals` |

---

## 2. 모듈 및 서브패스 인벤토리 (`@oa-sdk/authoring-kit`)

[packages/authoring-kit/package.json](../../packages/authoring-kit/package.json) 기준 **16개 Export (`package root` + 15개 subpath)** 및 CLI `bin`(`oa-authoring`) 구성입니다.

| Subpath | 엔트리 파일 | 포맷 / 계약 ID | 핵심 역할 |
|---|---|---|---|
| `.` | [`src/index.ts`](../../packages/authoring-kit/src/index.ts) | — | 전체 공개 API 통합 배럴 |
| `./guide` | [`src/guide.ts`](../../packages/authoring-kit/src/guide.ts) | `md-meta-authoring-guide/v1` | 선언형 가이드 검증·상속·렌더·마커 비파괴 동기화·드리프트 검사 |
| `./hash-spec-v1` | [`src/hash-spec-v1.ts`](../../packages/authoring-kit/src/hash-spec-v1.ts) | `hash-spec/v1` | 섹션 `RapidHash V3`(`rh3:`) + 원문/전송 `BLAKE3`(`b3:`) 엔진 |
| `./pins` | [`src/pins.ts`](../../packages/authoring-kit/src/pins.ts) | `md-meta-recipe-registry/v1` | 업스트림 레지스트리 SHA-256 및 아티팩트 `transferSeal` fail-closed 검증 |
| `./transports` | [`src/transports.ts`](../../packages/authoring-kit/src/transports.ts) | L1↔L2/L3 4-Transport | PM · CLI JSON · STDIO/Streamable HTTP MCP · `.md` HITL/SSE 실행 및 격리 가드 |
| `./prompt-pack` | [`src/prompt-pack.ts`](../../packages/authoring-kit/src/prompt-pack.ts) | `md-meta-prompt-pack/v1` | 상속형 프롬프트 컴파일(`PromptPackRegistry`) 및 Langfuse 링크 스키마 |
| `./blueprint` | [`src/blueprint.ts`](../../packages/authoring-kit/src/blueprint.ts) | `md-meta-procedure-blueprint/v1` | Kahn 위상 정렬, `stageKind` 검증, `CONF_NAMESPACE_COLLISION` 가드 |
| `./routing` | [`src/routing.ts`](../../packages/authoring-kit/src/routing.ts) | GPT-6 3-Tier | `gpt-6-luna` → `gpt-6.1-terra` → `gpt-6.2-sol` 라우터 |
| `./tsp` | [`src/tsp.ts`](../../packages/authoring-kit/src/tsp.ts) | TypeSpec `.tsp` SSOT | 고수준 컴파일/드리프트 검사/도메인 스캐폴더 래퍼 |
| `./compiler` | [`src/compiler/index.ts`](../../packages/authoring-kit/src/compiler/index.ts) | `authoring-tsp-ir/v1` | Frontend AST+Pragma · Canonical IR · 9-Rule Validator · `TspEmitterRegistry` |
| `./scanner` | [`src/scanner.ts`](../../packages/authoring-kit/src/scanner.ts) | `workspace-scan/v1` | `.vaultignore` · `stat(mtimeMs, size)` 캐시 · 섹션 diff · 무결성 검증 |
| `./vault` | [`src/vault/index.ts`](../../packages/authoring-kit/src/vault/index.ts) | `spec-vault-commit/v1` | Local-First `.spec-vault` CAS · 3-런타임 포트 · IR Diff · GraphDB 투영 · HTTP 동기화 |
| `./vault-edge` | [`src/vault/edge.ts`](../../packages/authoring-kit/src/vault/edge.ts) | Edge-Safe Subset | 순수 Web Standard Vault + `scanner-core` + Auth/AOP 코어 (0 `node:*`, 0 `Buffer`) |
| `./aop` | [`src/compat/auth-gateway/aop.ts`](../../packages/authoring-kit/src/compat/auth-gateway/aop.ts) | `[COMPAT:AUTH-GATEWAY]` (Deprecated) | `@oa-sdk/auth-gateway/aop` 격리 호환 심 (제거 체크리스트: [`compat/auth-gateway/README.md`](../../packages/authoring-kit/src/compat/auth-gateway/README.md)) |
| `./auth-edge` | [`src/compat/auth-gateway/edge.ts`](../../packages/authoring-kit/src/compat/auth-gateway/edge.ts) | `[COMPAT:AUTH-GATEWAY]` (Deprecated) | `@oa-sdk/auth-gateway/edge` 코어 격리 호환 심 (0 `node:*`, 0 `Buffer`) |
| `./auth` | [`src/auth/index.ts`](../../packages/authoring-kit/src/auth/index.ts) | `oa-auth-policy/v1` (Node) | 워크스페이스 전용 인증 파일시스템([`filesystem.ts`](../../packages/authoring-kit/src/auth/filesystem.ts)) · 인증 CLI 러너([`cli.ts`](../../packages/authoring-kit/src/auth/cli.ts)) + 1줄 `[COMPAT:AUTH-GATEWAY]` re-export |

---

## 3. 런타임 인터페이스 매트릭스

### 3.1 확장 가능한 저장소·이미터 포트

- **SQLite 포트 (`VaultSqliteDatabase`)**: `NodeVaultSqliteDatabase`(`node:sqlite`), `DoVaultSqliteDatabase`(Cloudflare DO `ctx.storage.sql`, `VAULT_DO_MAX_BIND_PARAMS = 90` 청킹), `WebVaultSqliteDatabase`(Browser `sql.js`)
- **CAS 블롭 포트 (`VaultBlobStoragePort`)**: `FsVaultBlobStorage`(로컬 디스크 `objects/b3/<2>/<64>`), `R2VaultBlobStorage`(Cloudflare R2), `SqliteTableVaultBlobStorage`(`cas_blobs` 테이블), `MemoryVaultBlobStorage`
- **저장소·동기화 포트**: `SpecVaultStore`(`PortableSqliteSpecVaultStore`, `LocalSpecVaultStore`, `InMemorySpecVaultStore`), `SpecVaultRemoteTransport`(`HttpSpecVaultRemoteTransport`, `DirectSpecVaultRemoteTransport`)
- **컴파일러 타깃 포트 (`TspTargetEmitter`)**: `jsonSchemaEmitter`, `typesDtsEmitter`, `standaloneGuardsEmitter`, `mdMetaRecipesEmitter`, `domainProfileEmitter`, `irJsonEmitter`, `mermaidGraphEmitter`

### 3.2 원격 동기화 HTTP 프로토콜 (`spec-vault-sync/v1`)

TS(`createSpecVaultHttpHandler` / `createCloudflareVaultWorker`)와 Rust([`server.rs`](../../crates/spec-vault-rs/src/server.rs))가 동일 계약을 구현합니다.

| Method & Path | 역할 | 응답·보안 규약 |
|---|---|---|
| `GET /v1/vault/health` | 서버 상태·프로토콜 버전·Ref 수 | `x-spec-vault-protocol: spec-vault-sync/v1` |
| `GET /v1/vault/refs`, `GET /v1/vault/refs/:name` | 브랜치·태그 Ref 조회 | Ref 미존재 시 HTTP `404` |
| `POST /v1/vault/refs/:name` | Optimistic CAS(`expectedCommitId`) Ref 갱신 | 불일치 시 HTTP `409 Conflict` |
| `POST /v1/vault/objects/missing` | 미보유 `b3:` 다이제스트 협상 | 잘못된 다이제스트 시 HTTP `400` |
| `GET /v1/vault/objects/:digest`, `PUT /v1/vault/objects/:digest` | BLAKE3 CAS Blob 송수신 | 업로드 BLAKE3 불일치 시 HTTP `400`; Rust는 SQLite 락 밖 `tokio::fs` 직접 처리 |
| `POST /v1/vault/commits`, `GET /v1/vault/commits/:id(/ancestors)` | 커밋 레코드·조상 체인 교환 | 경로 탈출 시 `UNSAFE_FILE_PATH` (HTTP `400`) |

### 3.3 이중 CLI 및 STDIO MCP 표면

- **TypeScript CLI (`oa-authoring`)**: `tsp <compile|check|inspect|scaffold>`, `guide <render|check|sync>`, `blueprint validate`, `pins verify`, `seal`, `scan [verify|diff]`, `vault <init|commit|status|log|diff|graph|branch|checkout|tag|promote|restore|remote|push|fetch|pull|sync|verify|gc|serve>`, `auth <issue|verify|inspect|check-policy>`
- **Rust CLI (`spec-vault`)**: `init`, `commit`, `status`, `log`, `diff`, `ir-diff`, `branch`, `tag`, `restore`, `remote <add|list>`, `push`, `fetch`, `pull`, `sync`, `pack`, `unpack`, `verify`, `gc`, `serve`, `scan`, `mcp`
- **Rust STDIO MCP (`spec-vault mcp`, 7개 툴)**: `vault_status`, `vault_log`, `vault_diff`, `vault_verify`, `vault_find_section`, `vault_ir_diff`, `vault_scan` (`vault_scan`은 `.spec-vault` 미초기화 워크스페이스에서도 독립 실행)

---

## 4. 핵심 계약 및 보안·결정론 불변식

1. **로컬 검증 중심 해시 경계 (`hash-spec/v1`)**:
   - `sections[].hash` (`RapidHash V3`, seed `0`, 64-bit, `rh3:<16hex>`): 로컬 마크다운 헤딩 단위 변경 검출용.
   - `doc_seal` / `digest` (`BLAKE3`, unkeyed 256-bit, `b3:<64hex>`): 파일·논리 문서 원문·전송 봉인 무결성 검증 및 CAS 주소 키.
2. **스캐너 비오염·무변조 원칙 (`workspace-scan/v1`)**:
   - 읽기 전용 `scanWorkspace`는 `cachePath`가 명시되지 않으면 워크스페이스에 캐시 파일을 생성하지 않습니다.
   - `.vaultignore`(글롭 · 디렉터리 패턴 · `#` 주석 · `!` 부정 재포함)는 TS(`scanner-core.ts`)와 Rust(`scanner.rs`)가 동일 DP 토크나이저로 평가합니다.
   - `verifyWorkspaceAgainstManifest` / `spec-vault scan --verify` / `oa-authoring scan verify`는 **항상 `noCache: true`**로 실행되어 파일 크기와 `mtime`이 동일한 변조도 검출합니다.
3. **TS ↔ Rust 비트 동일성**:
   - `computeVaultTreeDigest`와 `computeVaultCommitId`는 키 알파벳순 정렬 정규화 JSON([`canonical.ts`](../../packages/authoring-kit/src/vault/canonical.ts) · [`hash.rs`](../../crates/spec-vault-rs/src/hash.rs))과 ASCII 코드 포인트 경로 정렬(`a < b ? -1 : a > b ? 1 : 0`)을 사용해 양 언어 간 커밋 ID와 트리 해시가 비트 단위로 일치합니다.
4. **경로 탈출 차단 (`assertSafeVaultRelPath` / `validate_safe_rel_path`)**:
   - `..`, `.`, 선행 `/`, `\`, 드라이브 접두사, NUL 바이트를 Zod 스키마 · Store · Manager · Restore · HTTP/MCP 경계 전반에서 거부합니다.
5. **Edge 순수성 게이트 (`./aop` · `./auth-edge` · `./vault-edge`)**:
   - `dist/aop/index.js`, `dist/auth-edge/edge.js`, `dist/vault-edge/edge.js` 번들에는 `node:*` import 0건, `Buffer.` 참조 0건만 허용합니다. (`./aop`는 외부 의존성 0건, `./auth-edge`·`./vault-edge`는 `zod` 단독.)
6. **바이너리 스트리밍 팩 (`SVPK01\0\0`) · RFC 4648 §3.5 비가변성 & HTTPS TLS**:
   - Rust `pack`/`unpack`은 `zstd` 스트림 내부 `SVPK01\0\0` 바이너리 프레임(`spec-vault-pack/v2-bin`)을 사용하며, 원격 클라이언트는 `rustls-tls` HTTPS를 지원합니다. TS(`auth/core.ts`)와 Rust(`auth.rs`) 모두 Base64URL 미사용 패딩 비트가 0이 아닌 비정규 서명을 거부합니다.

---

## 5. 검증 및 거버넌스 매트릭스

| 검증 대상 | 테스트 파일 / 패키지 | 실행 명령 |
|---|---|---|
| 가이드 · 해시 · 핀 · 트랜스포트 · 프롬프트 · 청사진 · `.tsp` 컴파일러 | [`packages/authoring-kit/test/authoring-kit.test.ts`](../../packages/authoring-kit/test/authoring-kit.test.ts) | `pnpm --filter @oa-sdk/authoring-kit test` |
| 독립 로컬 스캐너 · stat 캐시 · `.vaultignore` · TS↔Rust scan parity | [`packages/authoring-kit/test/scanner.test.ts`](../../packages/authoring-kit/test/scanner.test.ts) | `pnpm --filter @oa-sdk/authoring-kit test` |
| Spec Vault CLI · 로컬 CAS · HTTP 동기화 | [`packages/authoring-kit/test/vault.test.ts`](../../packages/authoring-kit/test/vault.test.ts) | `pnpm --filter @oa-sdk/authoring-kit test` |
| 3-런타임(DO/R2/Web SQLite) · GraphDB 투영 · `./vault-edge` 순수성 · 경로 차단 | [`packages/authoring-kit/test/vault-portable-and-graph.test.ts`](../../packages/authoring-kit/test/vault-portable-and-graph.test.ts) | `pnpm --filter @oa-sdk/authoring-kit test` |
| 독립 `@oa-sdk/auth-gateway` (8 순수 번들 · `qa-sdk` 좌표 비트맵 · 서명 매트릭스 · 2-Pass FSM/#20 · Edge 가드 · 9계층 E2E) | [`packages/auth-gateway/test/auth-gateway.test.ts`](../../packages/auth-gateway/test/auth-gateway.test.ts) | `pnpm --filter @oa-sdk/auth-gateway test` |
| `[COMPAT:AUTH-GATEWAY]` 하위 호환 심 격리 · 번들 순수성 · 내부 역의존 0건 가드 | [`packages/authoring-kit/test/compat-auth-gateway.test.ts`](../../packages/authoring-kit/test/compat-auth-gateway.test.ts) | `pnpm --filter @oa-sdk/authoring-kit test` |
| 순수 Web Standard AOP 커널 · Pointcut · 보안 애스펙트 · 멀티서피스 위빙 | [`packages/authoring-kit/test/aop.test.ts`](../../packages/authoring-kit/test/aop.test.ts) | `pnpm --filter @oa-sdk/authoring-kit test` |
| 범용 멀티서피스 인증 · `oa1.*` 토큰 · FS/MCP/CLI/게이트웨이 · TS↔Rust 인증 상호운용 | [`packages/authoring-kit/test/auth.test.ts`](../../packages/authoring-kit/test/auth.test.ts) | `pnpm --filter @oa-sdk/authoring-kit test` |
| TS ↔ Rust SQLite/CAS/Axum HTTP/zstd/MCP 상호운용 | [`packages/authoring-kit/test/vault-rust-interop.test.ts`](../../packages/authoring-kit/test/vault-rust-interop.test.ts) | `pnpm --filter @oa-sdk/authoring-kit test` |
| Rust Data-Plane (해시 · 스캐너 · CAS · `SVPK01` 팩 · Axum 409 · Clippy 0경고) | [`crates/spec-vault-rs/tests/vault_rs_test.rs`](../../crates/spec-vault-rs/tests/vault_rs_test.rs) | `cargo clippy --manifest-path crates/spec-vault-rs/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path crates/spec-vault-rs/Cargo.toml` |
| Mastra DAG · LangGraph · Vercel AI SDK v7 · Studio API · GPT-6 평가 | [`examples/authoring-oa-sdk/spec-ops-agent-evals`](../../examples/authoring-oa-sdk/spec-ops-agent-evals/ORCHESTRATION.md) | `pnpm --dir examples/authoring-oa-sdk/spec-ops-agent-evals typecheck && pnpm --dir examples/authoring-oa-sdk/spec-ops-agent-evals test` |
| 모노레포 문서 · CLI · 정책 · API 인덱스 · 전체 타입체크 | 루트 스크립트 | `pnpm run check:docs && pnpm run check:cli-spec && pnpm run check:release-policy && pnpm run check:api-index && pnpm run check:feature-tests && pnpm run typecheck:all` |

---

## 6. 구현 변경 시 유지보수 체크리스트

1. **공개 Export / Subpath 변경 시**: [`src/index.ts`](../../packages/authoring-kit/src/index.ts) · `package.json` `exports` 갱신 후 [API Index](./api-index.md)와 [라이브러리 진입점 지도](../guides/library-entrypoints.md)를 즉시 맞추고 `pnpm run check:api-index`와 `pnpm run check:docs`로 확인합니다.
2. **해시 · 스캐너 · 커밋 · `spec-vault-sync/v1` 계약 변경 시**: TS(`scanner-core.ts` / `canonical.ts` / `remote.ts`)와 Rust(`hash.rs` / `scanner.rs` / `server.rs`) 양쪽을 동시에 수정하고 `scanner.test.ts` 및 `vault-rust-interop.test.ts`, `cargo clippy`를 반드시 실행합니다.
3. **`./vault-edge` 순수성 유지**: `scanner-core.ts`, `vault/canonical.ts`, `vault/remote.ts`, `vault/portable-store.ts`, `vault/storage-ports.ts`, `vault/types.ts`, `hash-spec-v1-core.ts` 내부에는 `node:*` import나 `Buffer`를 절대 사용하지 않습니다.
4. **워크스페이스 아티팩트 위생**: 테스트·운영 중 생성되는 `.spec-vault/`, `.spec-scan-cache.json`, `*.svpack.zst`, `.DS_Store`는 루트 `.gitignore`로 추적 대상에서 제외합니다.
