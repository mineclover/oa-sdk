# `oa-sdk-spec-vault-edge` — Cloudflare Workers (SQLite DO + R2) Reference Worker

`@oa-sdk/authoring-kit/vault-edge`(제로 `nodejs_compat`, 제로 `node:*`, 제로 `Buffer`)를 Cloudflare Workers + SQLite Durable Objects + R2 위에서 `spec-vault-sync/v1` 원격 서버로 구동하는 **프로덕션 단일(스테이징 미운영)** 레퍼런스 워커입니다.

## 비용 · 가성비 가이드 (Cost-First)

- **별도 스테이징 환경 미운영**: 중복 리소스 과금을 피하기 위해 로컬 `workerd`(`pnpm run verify:local`)에서 사전 검증한 뒤 프로덕션 단일 환경에만 배포합니다.
- **최저 비용(추가 과금 없음) 대안**: Cloudflare SQLite Durable Objects는 Workers Paid 플랜(월 5달러~)이 필요합니다. 추가 클라우드 비용 없이 운영하려면 로컬/기존 서버에서 Rust 단일 바이너리(`crates/spec-vault-rs` `spec-vault serve`, SQLite WAL + 디스크 CAS)를 우선 사용하세요.

## 구성 요소

- [wrangler.jsonc](./wrangler.jsonc): 단일 프로덕션 Worker(`oa-sdk-spec-vault-edge`), SQLite Durable Object(`SPEC_VAULT` / `new_sqlite_classes`), R2 버킷(`VAULT_BLOBS`), `observability` 로그·트레이스 활성화.
- [src/index.ts](./src/index.ts): `SpecVaultDurableObject`(`DurableObject` 상속) + `createCloudflareVaultWorker()` 멀티테넌트(`X-Vault-Key`) 라우터 + `createEdgeVaultAuthEngineFromEnv()` 통합 인증 + 구조화 JSON 로그. `VAULT_TOKEN` / `VAULT_SIGNING_SECRET`(`oa1.*` HMAC-SHA256 스코프·테넌트·VaultKey 바인딩 토큰) / `VAULT_AUTH_POLICY_JSON` 중 하나 이상이 필수이며, 미설정·공백 시 `HTTP 503` fail-closed로 차단하고 인증 실패 요청은 DO 라우팅 전에 거부합니다. R2 블롭은 테넌트별 키 프리픽스로 격리됩니다.
- [scripts/verify-edge-worker.ts](./scripts/verify-edge-worker.ts): 로컬 `workerd`(`--local`) 및 프로덕션 원격 URL(`--url`)에 대해 `401→200` 정적 Bearer 인증, `VAULT_SIGNING_SECRET` 기반 `oa1.*` 읽기 전용/스코프/테넌트·`allowVaultKeys` 교차 차단(`403`) 검증, BLAKE3 CAS 블롭 업로드, `409 CAS_MISMATCH`, `HttpSpecVaultRemoteTransport` `push`→`pull`→`verifyIntegrity`, 테넌트 R2 격리를 일괄 검증.
- 표준 인증 가이드: [멀티서피스 인증 & 조합형 게이트웨이 가이드](../../../docs/guides/orchestration-auth-and-gateway.md)

## 로컬 검증 (`workerd` + DO SQLite + R2, 과금 0)

```bash
# 1. oa-sdk 루트에서 @oa-sdk/authoring-kit 선행 빌드
pnpm --filter @oa-sdk/authoring-kit build

# 2. 바인딩 타입 생성 · 타입체크 · 드라이런 번들링 · 로컬 workerd E2E 검증
cd examples/authoring-oa-sdk/vault-edge-worker
pnpm run types
pnpm run typecheck
pnpm run deploy:dry-run
pnpm run verify:local
```

## 프로덕션 단일 배포 (필요 시)

```bash
cd examples/authoring-oa-sdk/vault-edge-worker

# 1. R2 버킷 생성 및 인증 시크릿 등록 (시크릿은 저장소에 커밋 금지)
wrangler r2 bucket create oa-sdk-spec-vault-blobs
wrangler secret put VAULT_TOKEN
# (권장) 스코프·테넌트·VaultKey 세분화 제어 시 서명 시크릿 또는 정책 JSON 추가 등록
# wrangler secret put VAULT_SIGNING_SECRET
# wrangler secret put VAULT_AUTH_POLICY_JSON

# 2. 프로덕션 배포 및 원격 검증
pnpm run deploy
VAULT_TOKEN="<prod-secret>" pnpm run verify:prod -- --url https://oa-sdk-spec-vault-edge.<subdomain>.workers.dev
```
