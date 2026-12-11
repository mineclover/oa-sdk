# `spec-vault-rs` (`spec-vault` CLI · HTTP Server · STDIO MCP)

`@oa-sdk/authoring-kit/vault`의 `.spec-vault/` SQLite WAL + BLAKE3 CAS 저장소와 `spec-vault-sync/v1` 원격 동기화 프로토콜, 그리고 `authoring-tsp-ir/v1` IR Diff를 **100% 비트 단위로 상호 운용**하도록 구현한 고성능 Rust Data-Plane입니다.

- 표준 가이드: [Spec Vault & Version Control](../../docs/guides/spec-vault-vcs.md) · [멀티서피스 인증 & 조합형 게이트웨이](../../docs/guides/orchestration-auth-and-gateway.md)
- TS 호스트 패키지: [authoring-kit README](../../packages/authoring-kit/README.md)

## 핵심 구성

- **비트 일치 해시 엔진 (`hash.rs`)**: SIMD `blake3` (`b3:<64-hex>`) + NFC/CRLF 정규화 + `rapidhash` V3 (`rh3:<16-hex>`)로 TypeScript `hash-spec-v1`과 동일한 섹션 봉인 산출.
- **독립 로컬 워크스페이스 스캐너 (`scanner.rs`, `workspace-scan/v1`)**: `rayon` 병렬 워킹, `.vaultignore`(`!` 부정 포함) · 글롭 필터, `stat(mtimeMs, size)` 증분 캐시(`--cache`), `noCache: true` 암호학적 매니페스트 검증(`--verify`), 섹션 단위 `diff_workspace_scans`(`--diff-base`). `manager.rs`가 커밋·상태 조회 시 동일 스캐너를 재사용합니다.
- **SQLite CAS + 바이너리 `zstd` 팩파일 (`store.rs`)**: `rusqlite` WAL(`PRAGMA busy_timeout=5000`) 및 `TransactionBehavior::Immediate` CAS Ref 갱신, `SVPK01` 바이너리 스트리밍 `spec-vault-pack/v2-bin`(`.svpack.zst`) 백업·복원(`pack`/`unpack`, 메타 64 MiB·블롭 128 MiB OOM 상한 보호), 경로 탈출 가드(`validate_safe_rel_path`), `verify_integrity`의 `COMMIT_ID_MISMATCH` 헤더 봉인 검증, 미도달 커밋·블롭 `gc`.
- **와이어 호환 무의존 인증 엔진 (`auth.rs`, `oa1.*`)**: 외부 크레이트 없이 구현한 FIPS 180-4 SHA-256 · RFC 2104 HMAC-SHA256 · Base64URL 서명 검증기(`oa1.<claims>.<sig>`). `@oa-sdk/authoring-kit/auth`에서 발급한 서명 토큰·스코프(`vault:*`, `mcp:*`)·테넌트(`tenantId`)·서피스 ACL(`vault.allowVaultKeys`/`allowRefs`/`denyRefs`, `mcp.allowTools`/`denyTools`)을 TS ↔ Rust 간 100% 상호 검증합니다.
- **`axum` 무잠금 블롭 서버 & HTTPS TLS (`server.rs`, `manager.rs`, `Cargo.toml`)**: `/v1/vault/*` (`spec-vault-sync/v1`) 엔드포인트, SQLite 락 밖 `tokio::fs` 병렬 블롭 Read/Write, `rustls-tls` HTTPS 클라이언트, 상수 시간 Bearer 인증(`--auth-env`) + HMAC-SHA256 서명 토큰(`--auth-secret-env`) 미설정/공백 fail-closed, 128 MiB 바디 상한(`413 PAYLOAD_TOO_LARGE`), `400`/`500` 상태 패리티, BLAKE3 업로드 검증(`400`), Optimistic CAS 충돌 차단(`409 CAS_MISMATCH`), 멀티 부모 위상 정렬 푸시 및 원격 non-2xx fail-closed.
- **IR 의미론적 Diff (`diff.rs`)**: Stage-1 TS 컴파일러가 생성한 `spec.ir.json`을 직접 비교(`ir-diff`)해 Breaking/Additive/Non-Breaking 및 `recommendedBump` 판정.
- **STDIO MCP 서버 (`mcp.rs`)**: line-delimited JSON-RPC 2.0 (`vault_status`, `vault_log`, `vault_diff`, `vault_verify`, `vault_find_section`, `vault_ir_diff`, `vault_scan` — `vault_scan`은 `.spec-vault` 미초기화 폴더에서도 동작). `--auth-env` / `--auth-secret-env` 연결 시 `_meta.authorization` 검증·스트리핑, `tools/list` 권한별 필터링, 미인증 `-32001` / 권한 부족 `-32003` fail-closed 응답 지원.

## 빌드 및 테스트

```bash
cargo fmt --manifest-path crates/spec-vault-rs/Cargo.toml -- --check
cargo clippy --manifest-path crates/spec-vault-rs/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path crates/spec-vault-rs/Cargo.toml
cargo build --manifest-path crates/spec-vault-rs/Cargo.toml

# 주요 CLI 명령
spec-vault scan --workspace . --out baseline.scan.json --json
spec-vault scan --workspace . --verify baseline.scan.json --json
spec-vault init --workspace . --json
spec-vault commit --workspace . --message "Baseline" --ir-json generated/spec.ir.json --reject-breaking --json
spec-vault pack --workspace . --out backup.svpack.zst --json
spec-vault init --workspace /tmp/restore --json && spec-vault unpack --workspace /tmp/restore --input backup.svpack.zst --json
spec-vault serve --vault-dir .spec-vault --host 127.0.0.1 --port 8788 --auth-secret-env OA_AUTH_SECRET --json
spec-vault mcp --workspace . --auth-secret-env OA_AUTH_SECRET
```
