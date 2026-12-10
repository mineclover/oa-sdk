# `oa-sdk-spec-vault-edge` — Cloudflare Workers (SQLite DO + R2) Reference Worker

`@oa-sdk/authoring-kit/vault-edge`(제로 `nodejs_compat`, 제로 `node:*`, 제로 `Buffer`)를 Cloudflare Workers + SQLite Durable Objects + R2 위에서 `spec-vault-sync/v1` 원격 서버로 구동·검증·배포하는 레퍼런스 워커입니다.

## 구성 요소

- [wrangler.jsonc](./wrangler.jsonc): SQLite Durable Object(`SPEC_VAULT` / `new_sqlite_classes`), R2 버킷(`VAULT_BLOBS`), `observability` 로그·트레이스 활성화, `staging` 환경 분리.
- [src/index.ts](./src/index.ts): `SpecVaultDurableObject`(`DurableObject` 상속) + `createCloudflareVaultWorker()` 멀티테넌트(`X-Vault-Key`) 라우터 + 구조화 JSON 로그.
- [scripts/verify-edge-worker.ts](./scripts/verify-edge-worker.ts): 로컬 `workerd`(`--local`) 및 스테이징 원격 URL(`--url`)에 대해 `401→200` 인증, BLAKE3 CAS 블롭 업로드, `409 CAS_MISMATCH`, `HttpSpecVaultRemoteTransport` `push`→`pull`→`verifyIntegrity`를 일괄 검증.

## 로컬 검증 (`workerd` + DO SQLite + R2)

```bash
# 1. oa-sdk 루트에서 @oa-sdk/authoring-kit 선행 빌드
pnpm --filter @oa-sdk/authoring-kit build

# 2. 바인딩 타입 생성 · 타입체크 · 드라이런 번들링 · 로컬 workerd E2E 검증
cd examples/authoring-oa-sdk/vault-edge-worker
pnpm run types
pnpm run typecheck
pnpm run deploy:dry-run
pnpm run deploy:staging:dry-run
pnpm run verify:local
```

## 스테이징 배포 및 원격 검증

```bash
cd examples/authoring-oa-sdk/vault-edge-worker

# 1. 스테이징 R2 버킷 생성 및 Bearer 토큰 시크릿 등록 (시크릿은 저장소에 커밋 금지)
wrangler r2 bucket create oa-sdk-spec-vault-blobs-staging
wrangler secret put VAULT_TOKEN --env staging

# 2. 스테이징 배포
pnpm run deploy:staging

# 3. 원격 spec-vault-sync/v1 실측 검증
VAULT_TOKEN="<staging-secret>" pnpm run verify:staging -- --url https://oa-sdk-spec-vault-edge-staging.<subdomain>.workers.dev
```
