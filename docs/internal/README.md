# 프로젝트 관리 SSOT

> 이 디렉터리의 문서가 단일 진실 소스(SSOT)입니다.
> 유저 가이드(`../guides/`)는 이 문서를 참조하며, 상세 정보를 직접 기술하지 않습니다.
> 문서의 유형·품질·변경 절차는 [`../spec-governance/`](../spec-governance/README.md)가 소유합니다.

## 문서 관계

```
spec.md (구현 현황 — 무엇이 작동하는가)
  ├─ 패키지별 기능 목록 + 테스트 수
  ├─ → feature-test-matrix.md (기능 ↔ 테스트 매핑)
  ├─ → user-scenario-tests.md (사용자 관점 E2E 시나리오)
  ├─ → api-index.md (각 함수/타입 상세)
  ├─ → oas32-coverage.md (OAS 기능별 커버리지)
  ├─ → definition-builder-compatibility-gates.md (builder parity validation gates)
  ├─ → typespec-roundtrip/production-operations.md (TypeSpec 운영·승격 절차)
  ├─ → typespec-roundtrip/ (현재 TypeSpec authoring·검증 자료)
  ├─ → release-management.md + release-policy.json (package versioning + patch note 운영)
  ├─ → release-readiness.md (artifact release 판단 입력과 evidence)
  ├─ → traceability.md (스펙↔코드 매핑)
  └─ → contract-boundaries.md (TypeSpec·OpenAPI·runtime·external owner 경계)

plan.md (로드맵 — 어디를 향하는가)
  ├─ Phase 1~6 현황
  └─ → goals/ (목표별 상세)

*.plan.md / *.todo.md (계획 — 아직 구현 완료가 아님)
  ├─ 예상 CLI/API와 acceptance criteria
  ├─ 구현 전 설계와 phase 순서
  └─ 완료 후 spec.md/api-index.md/feature-test-matrix.md로 승격

architecture/ (설계 결정)
  ├─ packages.md (패키지 구조 + 파일별 역할)
  └─ ADR 001~013
```

## 문서별 역할

| 문서 | 역할 | 업데이트 시점 |
|------|------|-------------|
| [../vision.md](../vision.md) | 핵심 철학과 주 목표 | 제품 방향/경계 변경 시 |
| [../concepts.md](../concepts.md) | 공통 용어와 계약 경계 정의 | 새 개념 추가/의미 변경 시 |
| [spec.md](./spec.md) | 구현 현황과 검증 진입점 | 기능 추가/제거 시 |
| [feature-test-matrix.md](./feature-test-matrix.md) | 기능별 테스트 파일·명령 매핑 | 기능/테스트 추가·이동·삭제 시 |
| [user-scenario-tests.md](./user-scenario-tests.md) | 사용자 관점 E2E 시나리오 테스트 목록 | 사용자 시나리오 테스트 추가·이동·삭제 시 |
| [api-index.md](./api-index.md) | 타입·함수 단일 소스 + 재구현 금지 | 함수/타입 추가 시 |
| [contract-boundaries.md](./contract-boundaries.md) | TypeSpec authoring, OpenAPI artifact/intake, downstream/runtime, external owner 경계 | 계약 source·artifact·consumer ownership 변경 시 |
| [behavior-ecs.spec.md](./behavior-ecs.spec.md) | 행동 데이터 Entity/Component/System SSOT, representative use case, baseline/local verification | 행동 수집/로깅 모델 변경 시 |
| [oas32-coverage.md](./oas32-coverage.md) | OAS 3.2 기능별 지원 매트릭스 | 새 기능 구현 시 |
| [domain-merge-inventory.md](./domain-merge-inventory.md) | legacy domain merge input checklist | legacy source reference 확인 시 |
| [definition-builder-compatibility-gates.md](./definition-builder-compatibility-gates.md) | builder validation/downstream gates and accepted differences | builder workflow 변경 시 |
| [typespec-roundtrip/production-operations.md](./typespec-roundtrip/production-operations.md) | TypeSpec 운영·승격·rollback 및 source ownership 절차 | TypeSpec production 절차 변경 시 |
| [typespec-roundtrip/](./typespec-roundtrip/) | 현재 TypeSpec authoring·extension·검증 자료 | TypeSpec contract 또는 검증 변경 시 |
| [release-management.md](./release-management.md) + [release-policy.json](./release-policy.json) | package-level versioning, Changesets 대상, patch note 운영 기준과 검증 manifest | 패키지 공개/릴리즈/패치노트 정책 변경 시 |
| [release-readiness.md](./release-readiness.md) | source preflight, artifact export, external npm promotion의 책임 경계와 release evidence | release candidate를 준비하거나 승인할 때 |
| [package-hygiene-decisions.md](./package-hygiene-decisions.md) | workspace 의존자가 없는 패키지의 유지·추출·제거 판단 자료 (사용자 결정 대기) | 패키지 소비자·tier·release 상태가 바뀌거나 결정이 내려질 때 |
| [traceability.md](./traceability.md) | 공식 스펙 § → 타입 → 코드 매핑 | 파일 추가/이동 시 |
| [plan.md](./plan.md) | 로드맵 + 아키텍처 | Phase 완료/추가 시 |
| [todo.md](./todo.md) | 열린 작업, 리포트 피드백 backlog(결정 대기), owner-gated backlog | 작업을 승인·완료하거나 리포트 피드백이 생길 때 |
| [todo-archive.md](./todo-archive.md) | 완료 항목의 구현·결정 이력과 종료된 backlog 기록 | `todo.md`의 항목을 완료해 옮길 때 |
| [verification/](./verification/) | 보장 항목·결함의 검증 원장(`registry.json`)과 자동 생성 현황(`status.md`) | 근거를 등록하거나 결함 상태가 바뀔 때 (`pnpm verification:report`) |
| [architecture/packages.md](./architecture/packages.md) | 패키지 구조 + 파일 역할 | 패키지/파일 변경 시 |
| [authoring-kit-implementation-ledger.md](./authoring-kit-implementation-ledger.md) | `@oa-sdk/authoring-kit` · `.tsp` 컴파일러 · `workspace-scan/v1` · Spec Vault · `spec-vault-rs` 구현·불변식·검증 SSOT | 스캐너/컴파일러/Vault/Rust Data-Plane 변경 시 |
| [orchestration-ops-handoff-and-tasks.md](./orchestration-ops-handoff-and-tasks.md) | 오케스트레이션 라이브 운영 테스트 기준선 · 실전 함정 · 불변식 · Track A~D 분할 태스크(T-01~T-12) 핸드오프 원장 | 운영 테스트 추가 또는 Track A~D 태스크 완료/갱신 시 |
| [goals/](./goals/) | 목표별 상세 스펙 | 목표 상태 변경 시 |

## 유저 가이드에서 참조하는 방법

```markdown
<!-- 유저 가이드에서 -->
→ [API 상세](../internal/api-index.md)
→ [에러 코드 목록](../internal/spec.md)
→ [OAS 커버리지](../internal/oas32-coverage.md)
```

SSOT에 상세가 있으므로 유저 가이드에서 동일 정보를 반복하지 않습니다.

## 계획과 완료 구분

- `*.plan.md`, `*.todo.md`는 구현 전 또는 진행 중 계획이다.
- `spec.md`는 구현되어 검증된 기능만 담는다.
- 계획 문서의 예상 타입, CLI, report shape은 구현 완료 전까지 완료 기능처럼 인용하지 않는다.
- 구현 완료 시 테스트, `api-index.md`, `feature-test-matrix.md`를 갱신한 뒤 `spec.md`로 승격한다.
