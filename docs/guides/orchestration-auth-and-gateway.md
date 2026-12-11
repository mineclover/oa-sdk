# 범용 멀티서피스 인증 & 조합형 게이트웨이 가이드

`@oa-sdk/authoring-kit/auth`(및 순수 Web Standard 제로-Node `@oa-sdk/authoring-kit/auth-edge`)를 기반으로 **파일 시스템 · MCP 2026-07-28 · CLI · ACP v2 · Spec Vault(TS / Rust / Cloudflare Workers) · Studio · 통합 게이트웨이** 전반에 일관된 fail-closed 인증·인가를 부착하는 정본 가이드입니다.

- TypeSpec SSOT 계약: [auth-policy.v1.tsp](../../packages/authoring-kit/tsp/auth-policy.v1.tsp) → [auth-policy.v1.schema.json](../../packages/authoring-kit/schemas/auth-policy.v1.schema.json)
- 코어 구현: [core.ts](../../packages/authoring-kit/src/auth/core.ts) · [mcp.ts](../../packages/authoring-kit/src/auth/mcp.ts) · [gateway.ts](../../packages/authoring-kit/src/auth/gateway.ts) · [filesystem.ts](../../packages/authoring-kit/src/auth/filesystem.ts) · [cli.ts](../../packages/authoring-kit/src/auth/cli.ts)
- Rust 와이어 호환 구현: [auth.rs](../../crates/spec-vault-rs/src/auth.rs)
- L2 통합 게이트웨이: [unified-gateway-server.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/unified-gateway-server.ts)
- 서버 기동·포트 배치: [오케스트레이션 서버 기동 & 운영 가이드](./orchestration-server-operations.md)

---

## 1. 아키텍처 개요

```mermaid
flowchart LR
  Caller["Client / IDE / Agent\n(Bearer · X-API-Key · oa1.* Token · Env)"]
  GW["Composable Auth Gateway\ncreateAuthGateway / gateway:serve\n(Auth · Scopes · Tenant · Attenuation · 429)"]
  FS["Authenticated Filesystem\n/v1/fs · createAuthenticatedFilesystem\n(Symlink Guard · Glob ACL · Byte Cap)"]
  MCP["MCP 2026-07-28\n/mcp · Mastra MCP · Rust spec-vault mcp\n(tools/list Filter · _meta Strip)"]
  CLI["CLI Transport & Runner\n/v1/cli · oa-authoring · Subprocess\n(Binary/Arg/Cwd ACL · Child Token)"]
  ACP["ACP v2 Adapter & Bridge\nacp:serve · AcpV2DelegationBridge\n(Session Owner Isolation · Policy Ceiling)"]
  VAULT["Spec Vault Sync\n/v1/vault · TS · Rust · Cloudflare DO/R2\n(vault:read/write · allowVaultKeys · allowRefs)"]
  STUDIO["Studio HTTP/SSE\n/api/studio\n(studio:read/execute/hitl · allowWorkspaces)"]

  Caller --> GW
  GW --> FS
  GW --> MCP
  GW --> CLI
  GW --> ACP
  GW --> VAULT
  GW --> STUDIO
```

### 핵심 설계 원칙 (Fail-Closed & Least Privilege)

1. **런타임 3종 완전 이식성**: `@oa-sdk/authoring-kit/auth-edge`는 `node:*` 임포트와 `Buffer`가 0건인 순수 Web Standard(`crypto.subtle`, `Uint8Array`, Fetch `Request`/`Response`) 번들이며 Node 24/26, Cloudflare Workers, Browser WASM에서 동일하게 동작합니다.
2. **와이어 호환 서명 능력 토큰(`oa1.<b64url(claims)>.<b64url(hmac-sha256)>`)**:
   - TypeScript(`issueSignedAuthToken`), Rust(`crates/spec-vault-rs/src/auth.rs`), Cloudflare Workers(`VAULT_SIGNING_SECRET`)가 동일한 HMAC-SHA256 서명 포맷을 검증합니다.
   - 키 회전(`kid` 키링), `exp`/`nbf`(클록 스큐 기본 30초), `iss`/`aud`, `jti` 즉시 폐기(`revokeTokenId`)를 지원합니다.
3. **단조 축소 위임(Monotonic Capability Attenuation)**: `engine.attenuateToken(parent, narrowerConstraints)`는 게이트웨이나 오케스트레이터가 하위 MCP/CLI/프록시 홉으로 전달할 **더 좁은 스코프·서피스·테넌트·짧은 TTL·낮은 `workspacePolicy` 상한**의 단기 자식 토큰을 안전하게 발급합니다. 권한 상승 시도 시 `AuthError('ESCALATION_DENIED')`로 즉시 차단됩니다.
4. **다중 프로바이더 & 시크릿 비노출**: 정적 Bearer / `X-API-Key`(상수 시간 비교, 이중 헤더 충돌 거부), `oa1.*` 서명 토큰, 선언형 `oa-auth-policy/v1` JSON 정책 파일, 사용자 정의 `AuthVerifier`(OIDC/JWKS/Cloudflare Access/mTLS/DB 조회)를 하나의 `AuthEngine`에서 합성하며, 모든 감사 로그(`auditSink`)는 원문 토큰 대신 BLAKE3 프리픽스 지문(`b3:<16-hex>`)만 기록합니다.

---

## 2. 서피스별 인증·스코프 매트릭스

| 서피스 (`surface`) | 대표 스코프 | 세부 ACL 규칙 (`AuthPrincipal`) | 적용 대상 |
| :--- | :--- | :--- | :--- |
| **`filesystem`** | `fs:read`, `fs:write`, `fs:delete`, `fs:list`, `fs:scan` | `allowPaths`, `denyPaths`(거부 우선), `operations`, `workspacePolicy`, `maxReadBytes`, `maxWriteBytes` + 심링크 탈출/Zero-Root-Pollution 차단 | `createAuthenticatedFilesystem`, `createAuthenticatedFilesystemHttpHandler`, `oa-authoring scan --auth-*` |
| **`mcp`** | `mcp:connect`, `mcp:tools:list`, `mcp:tools:call:<tool>`, `mcp:resources:list`, `mcp:resources:read` | `allowServers`, `allowTools`, `denyTools`(거부 우선), `allowResources`, `operations` + `tools/list` 자동 필터링 + `_meta.authorization` 제거 | `MastraAgentCatalogMcpServer`(HTTP/STDIO), `mastra-mcp-cli`, `executeStdioMcpTool`, `executeStreamableHttpMcpTool`, Rust `spec-vault mcp` |
| **`cli`** | `cli:exec:<binary>` | `allowBinaries`, `denyBinaries`, `allowSubcommands`, `denyArgPatterns`, `allowCwds`(canonical realpath), `allowEnvKeys` + 자식 감쇠 토큰 주입 | `executeAuthenticatedCliJsonTransport`, `createAuthenticatedCliHttpHandler`, `executeCliJsonTransport`, `oa-authoring auth` |
| **`acp`** | `acp:initialize`, `acp:session:create`, `acp:session:resume`, `acp:session:prompt`, `acp:session:cancel`, `acp:session:close`, `acp:agent:<id>`, `acp:admin` | `allowAgents`, `operations`, `maxWorkspacePolicy` + 세션 소유자 격리(`SESSION_OWNER_MISMATCH`) | `createAcpV2Adapter`, `acp:serve`, `AcpV2DelegationBridge` |
| **`vault`** | `vault:health`, `vault:read`, `vault:write`, `vault:cas-ref` | `allowVaultKeys`(`X-Vault-Key` 테넌트 격리), `allowRefs`, `denyRefs`, `operations` | TS `createSpecVaultHttpHandler`/`vault serve`, Rust `spec-vault serve`, Cloudflare Workers `vault-edge-worker` |
| **`studio`** | `studio:read`, `studio:execute`, `studio:hitl:resume`, `studio:proxy` | `allowWorkspaces`(워크스페이스 목록 필터 + 실행 차단), `operations` | `createStudioFetchHandler`, `studio:serve`, Studio UI(`sessionStorage` Bearer 입력) |
| **`gateway`** | 라우트별 `requiredScopes` | `pathPrefix`(최장 일치), `methods`, `public`(명시적 opt-in만 허용), `stripAuthHeaders`, `forwardPrincipalHeaders`, `attenuateDownstream`, `rateLimit`(`429 Retry-After`) | `createAuthGateway`, `createAuthGatewayNodeServer`, `gateway:serve` |

---

## 3. CLI 토큰 발급 · 검증 · 정책 검사 (`oa-authoring auth`)

원문 시크릿은 커맨드라인 인자(`argv`)에 절대 전달하지 않고 환경 변수 이름(`--secret-env`, `--token-env`)으로만 참조합니다.

```bash
export OA_AUTH_SECRET="<strong-32byte-hmac-secret>"

# 1. 서명 능력 토큰 발급 (파일시스템 + MCP 읽기 전용 + 5분 TTL)
export OA_AUTH_TOKEN="$(node packages/authoring-kit/dist/cli/index.js auth issue \
  --secret-env OA_AUTH_SECRET \
  --sub agent:reviewer \
  --scopes fs:read,fs:scan,mcp:connect,mcp:tools:list,mcp:tools:call:list_agents \
  --surfaces filesystem,mcp \
  --allow-paths 'docs/**,schemas/**' \
  --deny-paths 'docs/private/**' \
  --allow-tools list_agents,get_agent \
  --workspace-policy read-only \
  --ttl 300)"

# 2. 클레임 디코딩(비검증 진단) 및 서명·스코프 검증
node packages/authoring-kit/dist/cli/index.js auth inspect --token-env OA_AUTH_TOKEN --json
node packages/authoring-kit/dist/cli/index.js auth verify \
  --token-env OA_AUTH_TOKEN \
  --secret-env OA_AUTH_SECRET \
  --surface mcp \
  --scope mcp:tools:call:list_agents \
  --json

# 3. oa-auth-policy/v1 정책 파일 정적 검증
node packages/authoring-kit/dist/cli/index.js auth check-policy --policy ./auth-policy.json --json

# 4. 인증 부착 워크스페이스 스캔 (allowPaths/denyPaths 자동 강제)
node packages/authoring-kit/dist/cli/index.js scan \
  --dir examples/authoring-oa-sdk/agent-catalog \
  --auth-secret-env OA_AUTH_SECRET \
  --token-env OA_AUTH_TOKEN \
  --json
```

---

## 4. 통합 멀티서피스 게이트웨이 & 개별 서버 기동

모든 서버 CLI는 동일한 3종 인증 플래그(`--auth-env <ENV>`, `--auth-secret-env <ENV>`, `--auth-policy <file>`)를 지원하며, 지정된 환경 변수가 비어 있거나 누락되면 **fail-closed로 즉시 종료**합니다.

```bash
export OA_AUTH_SECRET="<strong-32byte-hmac-secret>"

# 1. 통합 멀티서피스 게이트웨이 기동 (Studio + MCP + Spec Vault + Filesystem + CLI를 단일 포트 8795로 통합)
#    인증 플래그 없이 실행 시 fail-closed 거부
cd examples/authoring-oa-sdk/spec-ops-agent-evals
pnpm run gateway:serve -- \
  --host 127.0.0.1 \
  --port 8795 \
  --auth-secret-env OA_AUTH_SECRET \
  --vault-dir ../agent-catalog \
  --fs-root ../agent-catalog \
  --enable-cli \
  --rate-limit-max 120 \
  --rate-limit-window-ms 60000

# 게이트웨이 헬스 및 현재 호출자 신원 확인(시크릿 비노출)
curl -s http://127.0.0.1:8795/_gateway/health
curl -s -H "Authorization: Bearer $OA_AUTH_TOKEN" http://127.0.0.1:8795/_gateway/whoami

# 2. 개별 서버에 직접 인증 부착
pnpm run studio:serve -- --port 8788 --auth-secret-env OA_AUTH_SECRET
pnpm run mcp:serve:http -- --port 8790 --auth-secret-env OA_AUTH_SECRET
pnpm run acp:serve -- --agent-id AGENT-ARCHITECTURE-REVIEWER --auth-secret-env OA_AUTH_SECRET

# 3. TS / Rust Spec Vault & Rust STDIO MCP (동일 oa1.* 토큰 와이어 호환)
node ../../../packages/authoring-kit/dist/cli/index.js vault serve \
  --vault-dir /path/to/.spec-vault --port 8789 --auth-secret-env OA_AUTH_SECRET

../../../crates/spec-vault-rs/target/debug/spec-vault serve \
  --vault-dir /path/to/.spec-vault --port 8789 --auth-secret-env OA_AUTH_SECRET

../../../crates/spec-vault-rs/target/debug/spec-vault mcp \
  --workspace /path/to/workspace --auth-secret-env OA_AUTH_SECRET
```

### Cloudflare Edge Worker (`vault-edge-worker`) 엣지 인증

`examples/authoring-oa-sdk/vault-edge-worker`는 기존 정적 `VAULT_TOKEN`뿐 아니라 `VAULT_SIGNING_SECRET` 또는 `VAULT_AUTH_POLICY_JSON` 시크릿을 지원합니다.

- 세 시크릿 모두 미설정 시 `HTTP 503 VAULT_TOKEN_NOT_CONFIGURED`로 fail-closed 차단합니다.
- `oa1.*` 토큰 사용 시 Durable Object를 깨우기 **이전** 워커 라우터 단계에서 서명·만료·`X-Vault-Key`(`allowVaultKeys`/`tenants`)·오퍼레이션을 선검증합니다.

---

## 5. 코드에서 조합형 게이트웨이 & 서피스 부착 예시

```ts
import {
  createAuthEngine,
  createAuthenticatedFilesystem,
  createAuthenticatedFilesystemHttpHandler,
  createAuthenticatedCliHttpHandler,
  createAuthGateway,
  createAuthGatewayNodeServer,
  createGatewayHttpProxyHandler,
  createSpecVaultHttpHandler,
} from '@oa-sdk/authoring-kit/auth'

const auth = createAuthEngine({
  signingKeys: { default: process.env.OA_AUTH_SECRET! },
  issuer: 'oa-platform',
})

const authFs = createAuthenticatedFilesystem({
  rootDir: '/abs/path/to/workspace',
  engine: auth,
})

const gateway = createAuthGateway({
  engine: auth,
  rateLimit: { maxRequests: 120, windowMs: 60_000 },
  routes: [
    {
      id: 'fs',
      pathPrefix: '/v1/fs',
      surface: 'filesystem',
      stripPrefix: true,
      handler: createAuthenticatedFilesystemHttpHandler(authFs),
    },
    {
      id: 'cli',
      pathPrefix: '/v1/cli',
      surface: 'cli',
      methods: ['POST'],
      stripPrefix: true,
      handler: createAuthenticatedCliHttpHandler({ engine: auth, attenuateChildToken: true }),
    },
    {
      id: 'upstream-mcp',
      pathPrefix: '/mcp',
      surface: 'mcp',
      methods: ['POST', 'DELETE'],
      attenuateDownstream: true,
      attenuatedTtlSec: 60,
      handler: createGatewayHttpProxyHandler({ targetBaseUrl: 'http://127.0.0.1:8790' }),
    },
  ],
})

const server = await createAuthGatewayNodeServer(gateway, { host: '127.0.0.1', port: 8795 })
```
