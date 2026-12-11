# `@oa-sdk/authoring-kit` 표준 작성 가이드 · 라이브러리 & 절차 엔진 규격

`@oa-sdk/authoring-kit`([패키지 README](../../packages/authoring-kit/README.md))은 도메인별로 흩어져 있던 작성 가이드, 프롬프트 팩, 절차 청사진, 무결성 해시(`hash-spec/v1`), 업스트림 핀 검증, 4대 실행 트랜스포트, GPT-6 3티어 모델 라우터를 **재사용 가능한 단일 표준 라이브러리**로 승격한 패키지입니다.

- 패키지 진입점: [라이브러리 진입점 지도](./library-entrypoints.md)
- `.tsp` 컴파일러 아키텍처 정본: [4단계 TypeSpec 스펙 컴파일러 가이드](./typespec-authoring-compiler.md)
- Local-First Spec Vault & 원격 동기화 정본: [Spec Vault & Version Control](./spec-vault-vcs.md) · [Rust Data-Plane (`spec-vault-rs`)](../../crates/spec-vault-rs/README.md)
- 구현 관리 원장(SSOT): [Authoring Kit 구현 관리 원장](../internal/authoring-kit-implementation-ledger.md)
- 오케스트레이션 공식 운영 가이드: [아키텍처·의존성](./orchestration-architecture.md) · [서버 운영](./orchestration-server-operations.md) · [에이전트 운영](./orchestration-agent-operations.md) · [평가 기준선](./orchestration-eval-benchmarks.md) · [AOP 인증 & 게이트웨이](./orchestration-auth-and-gateway.md)
- API 정본 인덱스: [API Index](../internal/api-index.md#authoring-kit-oa-sdkauthoring-kit)
- 예제 규격: [Authoring OA-SDK Overview](../../examples/authoring-oa-sdk/README.md) · [PROCEDURE-BLUEPRINT-SPEC.md](../../examples/authoring-oa-sdk/PROCEDURE-BLUEPRINT-SPEC.md) · [LIFECYCLE-ARCHITECTURE.md](../../examples/authoring-oa-sdk/LIFECYCLE-ARCHITECTURE.md)

---

## 1. 아키텍처와 15대 서브패스 엔트리포인트 (핵심 관심사 vs 횡단 관심사)

`@oa-sdk/authoring-kit`의 런타임 의존성은 **`@oa-sdk/auth-gateway` (`workspace:*`) + `@oa-sdk/codegen` (`workspace:*`) + `zod` 3개**뿐이며, `@mastra/core` · `ai` · `@langchain/*` 등 LLM/에이전트 프레임워크에 전혀 의존하지 않습니다. (`./aop` · `./auth-edge` · `./vault-edge`는 `node:*`와 `Buffer` 의존성마저 0개인 자체 인라인 순수 Web Standard 엔트리포인트입니다. AOP 커널·`qa-sdk` 좌표 비트맵·서명 매트릭스·2-Pass FSM·Edge Guard만 단독으로 쓰려면 [`@oa-sdk/auth-gateway`](../../packages/auth-gateway/README.md)를 직접 임포트하세요.)

| 관심사 축 | 서브패스 | 포맷 / 표준 | 핵심 역할 |
| :--- | :--- | :--- | :--- |
| **통합 배럴** | `@oa-sdk/authoring-kit` | — | 전체 공개 스키마·함수·타입 통합 배럴 |
| **SSOT 스펙 · 작성** | `@oa-sdk/authoring-kit/tsp` | TypeSpec `.tsp` SSOT | 고수준 `.tsp` 컴파일/드리프트 래퍼 및 단일 파일 스타터 스캐폴더(`scaffoldDomainTypeSpec`) |
| **SSOT 스펙 · 작성** | `@oa-sdk/authoring-kit/compiler` | 4-Stage `.tsp` Compiler | AST + `// @md.*` Pragma 프론트엔드 · `authoring-tsp-ir/v1` IR · 9대 의미 검증기 · 플러그형 타깃 이미터(`TspEmitterRegistry`) |
| **SSOT 스펙 · 작성** | `@oa-sdk/authoring-kit/guide` | `md-meta-authoring-guide/v1` | 선언형 작성 가이드 검증·상속(`extendsGuideId`)·마크다운/프롬프트 렌더링·비파괴 마커 동기화·BLAKE3+RapidHash V3 드리프트 검사 |
| **오케스트레이션 · 실행** | `@oa-sdk/authoring-kit/prompt-pack` | `md-meta-prompt-pack/v1` | `CORE_MD_META_PROMPT_PACK` 기반 상속형 프롬프트 컴파일(`PromptPackRegistry`) |
| **오케스트레이션 · 실행** | `@oa-sdk/authoring-kit/blueprint` | `md-meta-procedure-blueprint/v1` | Kahn 위상 정렬(`computeTopologicalStrata`), `stageKind` 완결성, `CONF_NAMESPACE_COLLISION` 검증 |
| **오케스트레이션 · 실행** | `@oa-sdk/authoring-kit/routing` | GPT-6 3-Tier | `gpt-6-luna` → `gpt-6.1-terra` → `gpt-6.2-sol` 단계·중요도 라우터 & 복구 가이드 변환 |
| **오케스트레이션 · 실행** | `@oa-sdk/authoring-kit/transports` | L1↔L2/L3 트랜스포트 | `pm-dispatch-eval` · `cli-json-step` · `mcp-agent-step`(STDIO + Streamable HTTP) · `md-hitl-ledger`, `CorrelationEnvelope`, `CONF-` / Zero Root Pollution 가드 |
| **무결성 · 스캔 · Vault** | `@oa-sdk/authoring-kit/hash-spec-v1` | `hash-spec/v1` | 개별 섹션 변경 검출(`RapidHash V3`, seed `0`, `rh3:`) + 원문/전송 봉인(`BLAKE3`, unkeyed 256-bit, `b3:`) |
| **무결성 · 스캔 · Vault** | `@oa-sdk/authoring-kit/pins` | `md-meta-recipe-registry/v1` / `video-models-consumption-pin/v1` | 업스트림 원천 SHA-256 검증 + BLAKE3 `transferSeal` 계산·전송 검증(`verifyArtifactTransferSeals`) |
| **무결성 · 스캔 · Vault** | `@oa-sdk/authoring-kit/scanner` | `workspace-scan/v1` | `.vaultignore` + 증분 `stat(mtimeMs, size)` 캐시 기반 독립 로컬 스캐너 · 섹션 단위 `diff` · 암호학적 매니페스트 무결성 검증 |
| **무결성 · 스캔 · Vault** | `@oa-sdk/authoring-kit/vault` | `spec-vault-sync/v1` | Local-First `.spec-vault` BLAKE3 CAS + SQLite WAL + `.tsp` IR Diff + `bun-graph-db` 시맨틱 그래프 투영 + HTTP 원격 동기화 |
| **무결성 · 스캔 · Vault** | `@oa-sdk/authoring-kit/vault-edge` | Pure Web Standard | 제로 `node:*` · 제로 `Buffer` 전용 Vault/스캐너/Auth 코어 (Cloudflare Durable Objects + R2 / Browser WASM `sql.js`) |
| **횡단 관심사 (AOP · 보안)** | `@oa-sdk/authoring-kit/aop` | Pure Web Standard AOP | `@oa-sdk/auth-gateway/aop`의 100% 하위 호환 re-export (도메인 중립 AOP 커널 `JoinPoint`/`Pointcut`/`Advice`/`Weaver`, `AOP_ORDER` 10→12→15→20→22→25→30→40→50→60→70→100) |
| **횡단 관심사 (AOP · 보안)** | `@oa-sdk/authoring-kit/auth-edge` | `oa-auth-policy/v1` (Pure Web) | `@oa-sdk/auth-gateway/edge` 코어 하위 호환 re-export: 멀티서피스 인증 엔진, `oa1.*` 능력 토큰, 단조 축소, 보안 애스펙트, AOP 기반 `createAuthGateway` |
| **횡단 관심사 (AOP · 보안)** | `@oa-sdk/authoring-kit/auth` | `oa-auth-policy/v1` (Full Node) | `./auth-edge` + `@oa-sdk/auth-gateway/node` + 심링크 차단 인증 파일시스템(`createAuthenticatedFilesystem`), 인증 CLI 러너(`executeAuthenticatedCliJsonTransport`) |

---

## 2. TypeSpec (`.tsp`) SSOT 우선 도메인 온보딩 워크플로우

신규 도메인(예: [Character Bible 예제](../../examples/authoring-oa-sdk/character-bible/README.md))은 JSON Schema나 레시피를 손으로 작성하지 않고 **단일 `.tsp` 파일 + `// @md.*` Pragma**를 기준으로 다음 4단계로 구성합니다 ([컴파일러 상세 규격](./typespec-authoring-compiler.md)).

1. **TypeSpec `.tsp` SSOT 선언 & 4단계 컴파일 (`tsp/` → `schemas/`, `config/`, `generated/`)**:
   - `oa-authoring tsp scaffold --domain <id>`로 `// @md.*` Pragma가 포함된 단일 `.tsp`를 생성하고, `oa-authoring tsp inspect`로 IR 및 9대 의미 규칙(Axis A 섀도잉, `role=identity`, `section-ref` 대상 등)을 검증합니다.
   - `oa-authoring tsp compile --emit-profile ... --emit-ir ... --emit-mermaid ... --emit-types ... --emit-guards ...`로 Draft 2020-12 JSON Schema, `.d.ts`, Zero-Eval 가드, SHA-256 `*.recipe.json` + `registry.json`, `profile.json`, `spec.ir.json`, `spec-graph.mmd`를 일괄 생성합니다.
   - `oa-authoring tsp check`로 BLAKE3 `transferSeal` 기반 드리프트 0건을 강제합니다.
2. **선언형 작성 가이드 (`md-meta-authoring-guide/v1`)**:
   - 모든 도메인 가이드는 `extendsGuideId: "core-md-meta-authoring-guide"`를 통해 TypeSpec SSOT, Axis A 단일 소유권, `section-ref` 실존성, 무플레이스홀더, OpenAI `/v1/responses` 및 `hash-spec/v1` 불변 규칙을 자동 상속합니다.
   - `syncAuthoringGuideMarkdown`은 `<!-- oa-authoring-guide:start --> ... <!-- oa-authoring-guide:end -->` 구간만 원자적으로 갱신하므로, 문서 상단 Frontmatter/체크포인트와 하단 `<!-- ttsc-doc:guidebook:start --> ... <!-- ttsc-doc:guidebook:end -->` · `## Backlinks`를 100% 보존합니다.
   - `checkAuthoringGuideDrift`로 섹션별 `rh3:` RapidHash V3 해시와 문서 전체 `b3:` BLAKE3 봉인을 대조합니다.
3. **공유 프롬프트 팩 & DAG 청사진 (`prompts/`, `blueprints/`)**:
   - `PromptPackRegistry` 상속(`extendsPackId: "core-md-meta-pack"`)과 `oa-authoring blueprint validate`를 통해 위상 정렬(`computeTopologicalStrata`), `stageKind` 완결성, `CONF_NAMESPACE_COLLISION`을 검증합니다.
4. **엄격 미싱링크 & Live/HITL 운영 실행**:
   - `spec-platform meta check --strict`로 참조 무결성을 검증하고, Mastra DAG + OpenAI `/v1/responses` + Langfuse Cloud 파이프라인에서 슬롯 채움과 `rh3:`/`b3:` 무결성 봉인을 검증합니다.

---

## 3. 표준 CLI (`oa-authoring`) 및 실행 규약

```bash
# TypeSpec (.tsp) SSOT 스캐폴딩 · IR/의미 검사 · 컴파일 · 드리프트 검사
oa-authoring tsp scaffold --domain <id> --out tsp/<id>.tsp
oa-authoring tsp inspect  --entry tsp/main.tsp --mermaid --json
oa-authoring tsp compile  --entry tsp/main.tsp --out-dir schemas --emit-types generated/types.d.ts --emit-guards generated/guards --recipes-meta tsp/recipes.meta.json
oa-authoring tsp check    --entry tsp/main.tsp --out-dir schemas --json

# 선언형 가이드 동기화 및 드리프트 검증
oa-authoring guide sync   --spec <guide.json> --file <docs/DOCUMENTATION-GUIDE.md>
oa-authoring guide check  --spec <guide.json> --file <docs/DOCUMENTATION-GUIDE.md> --json
oa-authoring guide render --spec <guide.json> --prompt

# 청사진 · 업스트림 핀 · 파일 봉인 · 독립 워크스페이스 스캔 검증
oa-authoring blueprint validate --file <blueprints/*.procedure.json> --json
oa-authoring pins verify --json
oa-authoring seal --file <artifact.md> --markdown-sections --json
oa-authoring scan --dir . --cache .spec-scan-cache.json --out baseline.scan.json --json
oa-authoring scan verify --dir . --baseline baseline.scan.json --json
oa-authoring scan diff --dir . --base baseline.scan.json --json

# Local-First Spec Vault 및 동시 원격 동기화 ([Spec Vault 가이드](./spec-vault-vcs.md))
oa-authoring vault init   --workspace <dir> --json
oa-authoring vault commit --workspace <dir> --message "<msg>" --entry tsp/main.tsp --reject-breaking --json
oa-authoring vault sync   --workspace <dir> --remote origin --json
oa-authoring vault serve  --vault-dir <dir>/.spec-vault --host 127.0.0.1 --port 8789 --auth-secret-env OA_AUTH_SECRET

# 범용 멀티서피스 인증 토큰 발급 · 검증 · 정책 검사 ([AOP 인증 & 게이트웨이 가이드](./orchestration-auth-and-gateway.md))
oa-authoring auth issue --secret-env OA_AUTH_SECRET --sub agent:reviewer --scopes fs:read,mcp:tools:list --surfaces filesystem,mcp --json
oa-authoring auth verify --token-env OA_AUTH_TOKEN --secret-env OA_AUTH_SECRET --surface mcp --scope mcp:tools:list --json
oa-authoring auth inspect --token-env OA_AUTH_TOKEN --json
oa-authoring auth check-policy --policy auth-policy.json --json
```

- **OpenAI API 표준**: 프로덕션 오케스트레이션 러너(`ai-sdk`, `mastra`, `slot-filler`, `studio-workflows`)는 `@ai-sdk/openai`의 `provider.responses(modelId)`(`POST /v1/responses`)를 사용합니다.
- **서버 · 에이전트 운영 상세**: 포트 분리(`8788` Studio / `8789` Spec Vault / `4173` Meeting SSE), `.env` 규칙, HITL/DAG 운영 절차는 [오케스트레이션 서버 운영 가이드](./orchestration-server-operations.md) 및 [오케스트레이션 에이전트 운영 가이드](./orchestration-agent-operations.md)를 참고하세요.
- **격리 및 네임스페이스 불변식**: PM 계약(`CONF-ART-*`)과 회의 원장(`CONF-01`) 혼용 시 `CONF_NAMESPACE_COLLISION`으로 차단하며, 모든 임시 산출물/원장은 격리 temp 또는 `artifacts/runs/<runId>/` 하위만 허용합니다.
