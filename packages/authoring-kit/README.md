# `@oa-sdk/authoring-kit`

표준화된 `md-meta` 작성 가이드 규격(`md-meta-authoring-guide/v1`), 섹션 6.4 무결성 해시(`hash-spec/v1`: RapidHash V3 + unkeyed BLAKE3), 업스트림 핀/레지스트리 검증기, 4대 실행 트랜스포트, 공유 프롬프트 팩(`md-meta-prompt-pack/v1`), 절차 청사진(`md-meta-procedure-blueprint/v1`), OpenAI GPT-6 3티어 모델 라우터를 제공하는 경량 라이브러리 패키지입니다.

- 표준 운영 가이드: [Authoring Kit 표준 가이드](../../docs/guides/authoring-kit-standard.md)
- 4단계 `.tsp` 컴파일러 가이드: [TypeSpec Authoring Compiler](../../docs/guides/typespec-authoring-compiler.md)
- Spec Vault 버전 관리 가이드: [Spec Vault & Version Control](../../docs/guides/spec-vault-vcs.md)
- AOP 횡단 관심사 · 멀티서피스 인증 & 게이트웨이 가이드: [AOP 인증 & 조합형 게이트웨이 가이드](../../docs/guides/orchestration-auth-and-gateway.md)
- Rust 고성능 Data-Plane: [spec-vault-rs README](../../crates/spec-vault-rs/README.md)
- 통합 절차 규격: [PROCEDURE-BLUEPRINT-SPEC.md](../../examples/authoring-oa-sdk/PROCEDURE-BLUEPRINT-SPEC.md)
- API 정본 인덱스: [API Index](../../docs/internal/api-index.md)

## 서브패스 엔트리포인트

| 서브패스 | 역할 | 주요 Export |
| :--- | :--- | :--- |
| `@oa-sdk/authoring-kit` | 전체 공개 배럴 | 모든 표준 스키마·함수·타입 |
| `@oa-sdk/authoring-kit/guide` | `md-meta-authoring-guide/v1` 검증·렌더·동기화·드리프트 | `CORE_MD_META_AUTHORING_GUIDE`, `loadAuthoringGuideSpec`, `renderAuthoringGuideMarkdown`, `renderAuthoringGuidePrompt`, `syncAuthoringGuideMarkdown`, `checkAuthoringGuideDrift` |
| `@oa-sdk/authoring-kit/hash-spec-v1` | 섹션 6.4 `hash-spec/v1` 해시 엔진 | `rapidHashV3`, `blake3Unkeyed`, `sealMdMetaDocument`, `diffSectionHashes`, `computeFileTransferSeal`, `verifyFileTransferSeal` |
| `@oa-sdk/authoring-kit/pins` | SHA-256 + BLAKE3 fail-closed 핀 검증기 | `verifyMdMetaRegistryPins`, `verifyGoogleToolsVendorPin`, `verifyArtifactTransferSeals` |
| `@oa-sdk/authoring-kit/transports` | 4대 실행 트랜스포트 & 격리 가드 | `executePmDispatchEvalTransport`, `executeCliJsonTransport`, `executeStdioMcpTool`, `runMeetingLedgerMdHitlSyncAndVerify`, `assertSafeArtifactIsolationPath` |
| `@oa-sdk/authoring-kit/prompt-pack` | 공유 프롬프트 팩 상속·컴파일 | `CORE_MD_META_PROMPT_PACK`, `PromptPackRegistry`, `createDefaultPromptPackRegistry` |
| `@oa-sdk/authoring-kit/blueprint` | DAG 절차 청사진 검증·위상 정렬 | `validateProcedureBlueprint`, `computeTopologicalStrata`, `exportProcedureBlueprintJsonSchema` |
| `@oa-sdk/authoring-kit/routing` | GPT-6 3티어 라우팅 & 복구 카탈로그 | `resolveModelLadder`, `formatGateRemediationFeedback`, `clampReasoningEffortForModel` |
| `@oa-sdk/authoring-kit/tsp` | TypeSpec (`.tsp`) SSOT 고수준 래퍼 & 스캐폴더 | `compileAuthoringTypeSpec`, `checkAuthoringTypeSpecDrift`, `scaffoldDomainTypeSpec`, `AUTHORING_KIT_TSP_CONTRACTS` |
| `@oa-sdk/authoring-kit/compiler` | 4단계 `.tsp` IR · Pragma · 의미 검증 · 플러그형 이미터 엔진 | `inspectAuthoringSpecIr`, `compileAuthoringSpecPipeline`, `validateAuthoringSpecIr`, `TspEmitterRegistry`, `createDefaultTspEmitterRegistry` |
| `@oa-sdk/authoring-kit/scanner` | 독립 로컬 워크스페이스 스캐너 (`workspace-scan/v1`): `.vaultignore` + 증분 `stat(mtimeMs, size)` 캐시 · 섹션 diff · 매니페스트 무결성 검증 | `scanWorkspace`, `verifyWorkspaceAgainstManifest`, `diffWorkspaceScans`, `parseVaultIgnoreRules`, `sealMarkdownWithSpans`, `saveScanManifest`, `loadScanManifest` |
| `@oa-sdk/authoring-kit/vault` | Local-First `.spec-vault` CAS · Cloudflare DO/R2 3-런타임 포트 · `.tsp` IR Diff · `bun-graph-db` 시맨틱 그래프 투영 · 동시 HTTP 원격 동기화(`spec-vault-sync/v1`) | `initSpecVault`, `openSpecVault`, `SpecVaultManager`, `PortableSqliteSpecVaultStore`, `createCloudflareDurableObjectVault`, `createCloudflareVaultWorker`, `projectVaultToSemanticGraph`, `analyzeVaultImpact`, `syncVaultProjectionToGraphDb`, `createSpecVaultNodeServer` |
| `@oa-sdk/authoring-kit/vault-edge` | **제로 `node:*`·제로 `Buffer`** 순수 Web Standard 엣지/브라우저 전용 Vault + 스캐너 + Auth/Gateway 코어 서브패스 | `PortableSqliteSpecVaultStore`, `DoVaultSqliteDatabase`, `WebVaultSqliteDatabase`, `R2VaultBlobStorage`, `SqliteTableVaultBlobStorage`, `createSpecVaultHttpHandler`, `createCloudflareDurableObjectVault`, `createCloudflareVaultWorker`, `createEdgeVaultAuthEngineFromEnv`, `createAuthEngine`, `createAuthGateway`, `issueSignedAuthToken`, `verifySignedAuthToken` |
| `@oa-sdk/authoring-kit/aop` | **제로 `node:*`·제로 `Buffer`** 순수 Web Standard AOP 합성 커널([`@oa-sdk/auth-gateway/aop`](../auth-gateway/README.md) 호환 re-export) | `AOP_ORDER`, `matchesPointcut`, `composeAspects`, `createAspectWeaver`, `weaveFunction`, `weaveObject`, `weaveFetchHandler`, `createSlidingWindowRateLimitAspect`, `createTelemetryAuditAspect`, `createTimeoutAspect`, `createSecurityHeadersAspect` |
| `@oa-sdk/authoring-kit/auth` | 범용 멀티서피스 인증·`oa1.*` 능력 토큰·보안 AOP 애스펙트·조합형 게이트웨이([`@oa-sdk/auth-gateway`](../auth-gateway/README.md) 호환 re-export) + 인증 파일시스템·CLI 가드 | `createAuthEngine`, `buildAuthEngineFromPolicy`, `issueSignedAuthToken`, `verifySignedAuthToken`, `createAuthAspect`, `createAttenuationAspect`, `createAuthAuditAspect`, `createMcpAuthAspect`, `weaveMcpToolHandler`, `createAuthenticatedFilesystem`, `executeAuthenticatedCliJsonTransport`, `createAuthGateway`, `createAuthGatewayNodeServer`, `createGatewayHttpProxyHandler` |
| `@oa-sdk/authoring-kit/auth-edge` | **제로 `node:*`·제로 `Buffer`** 순수 Web Standard AOP + 인증 엔진·보안 애스펙트·MCP 가드·조합형 게이트웨이([`@oa-sdk/auth-gateway/edge`](../auth-gateway/README.md) 코어 호환 re-export) | `createAspectWeaver`, `createAuthEngine`, `issueSignedAuthToken`, `verifySignedAuthToken`, `attenuatePrincipalToSignedToken`, `createAuthAspect`, `createMcpAuthAspect`, `weaveMcpToolHandler`, `authorizeMcpJsonRpcRequest`, `filterAuthorizedMcpTools`, `createAuthGateway`, `createGatewayHttpProxyHandler` |

## `oa-authoring` CLI

```bash
# TypeSpec (.tsp) SSOT 스캐폴딩 · IR/의미 검사 · 7대 타깃 일괄 컴파일 · BLAKE3 드리프트 검사
oa-authoring tsp scaffold --domain <id> --out tsp/<id>.tsp
oa-authoring tsp inspect  --entry tsp/<id>.tsp --mermaid --json
oa-authoring tsp compile  --entry tsp/<id>.tsp --out-dir schemas --emit-types generated/types.d.ts --emit-guards generated/guards --emit-profile config/profile.json --emit-ir generated/spec.ir.json --emit-mermaid generated/spec-graph.mmd
oa-authoring tsp check    --entry tsp/<id>.tsp --out-dir schemas --json

# 선언형 가이드 마크다운/프롬프트 렌더링 및 비파괴 동기화
oa-authoring guide render --spec config/authoring-guide.json --prompt
oa-authoring guide sync   --spec config/authoring-guide.json --file docs/DOCUMENTATION-GUIDE.md
oa-authoring guide check  --spec config/authoring-guide.json --file docs/DOCUMENTATION-GUIDE.md --json

# 절차 청사진 DAG 및 업스트림 핀/해시 검증 · 독립 로컬 워크스페이스 스캐너
oa-authoring blueprint validate --file blueprints/meeting-hitl-ledger.procedure.json
oa-authoring pins verify --json
oa-authoring seal --file docs/DOCUMENTATION-GUIDE.md --markdown-sections --json
oa-authoring scan --dir . --cache .spec-scan-cache.json --out baseline.scan.json --json
oa-authoring scan verify --dir . --baseline baseline.scan.json --json
oa-authoring scan diff --dir . --base baseline.scan.json --json

# Spec Vault 로컬 저장소 + 동시 원격 HTTP 동기화
oa-authoring vault init   --workspace . --json
oa-authoring vault commit --workspace . --message "Initial SSOT" --entry tsp/main.tsp --reject-breaking --json
oa-authoring vault remote add --workspace . --name origin --kind http --endpoint http://127.0.0.1:8788 --sync-mode push-on-commit --json
oa-authoring vault graph  --workspace . --impact model:CharacterProfile --json
oa-authoring vault sync   --workspace . --remote origin --json

# 범용 멀티서피스 인증 토큰 발급 · 검증 · 정책 검사 (`oa-auth-policy/v1`)
oa-authoring auth issue --secret-env OA_AUTH_SECRET --sub agent:reviewer --scopes fs:read,mcp:tools:list --surfaces filesystem,mcp --json
oa-authoring auth verify --token-env OA_AUTH_TOKEN --secret-env OA_AUTH_SECRET --surface mcp --scope mcp:tools:list --json
oa-authoring auth inspect --token-env OA_AUTH_TOKEN --json
oa-authoring auth check-policy --policy auth-policy.json --json
```
