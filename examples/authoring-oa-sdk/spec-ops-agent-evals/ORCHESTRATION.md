# 오케스트레이션 문서 허브 (`spec-ops-agent-evals`)

이 패키지의 상세 아키텍처, 서버 운영, 에이전트 운영, 평가 기준선은 **역할별 단일 정본(SSOT)** 으로 분리되어 `docs/guides/` 아래에서 관리됩니다.

## 역할별 공식 가이드 (SSOT)

| 역할 / 대상 | 공식 문서 | 다루는 내용 |
| :--- | :--- | :--- |
| **시스템 구조 · 의존성** | [오케스트레이션 시스템 아키텍처](../../../docs/guides/orchestration-architecture.md) | 3계층 구조, 패키지·런타임 의존성 매트릭스, Zero-LangChain 프로덕션 경계, `workspace-registry` · `studio-ui` 분리, L1 12대 서브패스 지도 |
| **서버 기동 · 포트 · API** | [오케스트레이션 서버 운영 가이드](../../../docs/guides/orchestration-server-operations.md) | `.env` 탐색 우선순위, 포트 배치표(`8788` Studio / `8789` Spec Vault / `4173` Meeting SSE), 전체 Studio HTTP/SSE API, Vault 서버·영속화 운영 |
| **에이전트 · DAG · HITL · CI** | [오케스트레이션 에이전트 운영 가이드](../../../docs/guides/orchestration-agent-operations.md) | 5계층 파이프라인, GPT-6 3티어 라우팅(`cost-first`/`balanced`/`high-quality`), 시나리오 A~E(`curl`/CLI), Langfuse 관측성, 트러블슈팅 |
| **프레임워크 비교 평가** | [오케스트레이션 평가 하네스 & 벤치마크](../../../docs/guides/orchestration-eval-benchmarks.md) | 8종 `DIVERSE_AUTHORING_CASES`, 6종 런타임 실측 비교 매트릭스, 비교 CLI 및 오프라인 회귀 스위트 |
| **Mastra + ACP v2 + `md-meta` 개념** | [Mastra + ACP v2 + MCP + `md-meta` 개념 정본](../../../docs/guides/orchestration-mastra-acp-md-meta.md) | 4-평면 모델, 정적 선언(`md-meta`) vs 동적 세션(ACP v2/`AgentController`) 경계, `agent-delegate` 위임 및 `agent-catalog` 실증 |
| **운영 핸드오프 · 분할 태스크** | [오케스트레이션 운영 핸드오프 & 태스크 원장](../../../docs/internal/orchestration-ops-handoff-and-tasks.md) | 라이브 운영 스모크(`pnpm run ops:smoke`), 실전 함정 5건, Track A~D 분할 태스크(`T-01`~`T-12`) |

## 관련 하위 규격

- 코어 표준 & CLI: [`@oa-sdk/authoring-kit`](../../../packages/authoring-kit/README.md) · [Authoring Kit 표준 가이드](../../../docs/guides/authoring-kit-standard.md) · [Spec Vault VCS](../../../docs/guides/spec-vault-vcs.md)
- 절차 엔진 · 라이프사이클: [PROCEDURE-BLUEPRINT-SPEC.md](../PROCEDURE-BLUEPRINT-SPEC.md) · [LIFECYCLE-ARCHITECTURE.md](../LIFECYCLE-ARCHITECTURE.md)

## 빠른 시작

```bash
# 1. L1 코어 빌드 (oa-sdk 루트)
pnpm --filter @oa-sdk/authoring-kit build

# 2. 오프라인 회귀 검증 (12 스위트 / 66 오프라인 테스트)
cd examples/authoring-oa-sdk/spec-ops-agent-evals
pnpm install && pnpm run typecheck && pnpm run test

# 3. Studio 서버 기동 (영속 SQLite Storage + SpecVault 연결, --help 지원)
pnpm run studio:serve -- --port 8788 --storage-path .studio/studio.db --vault-dir ../agent-catalog
```
