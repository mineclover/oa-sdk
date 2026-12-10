---
catalogScope: architecture-governance
defaultSectionSchema: skill-spec
owner: platform/agent-orchestration
---

# Architecture Review Skills

### SKILL-CONTRACT-REVIEW — 계약 경계 및 스키마 정합성 검토

```yaml meta schema=skill-spec
id: SKILL-CONTRACT-REVIEW
name: 계약 경계 및 스키마 정합성 검토
domain: architecture-governance
version: 1.0.0
status: active
requiredTools:
  - schema-validator
```

#### 수행 방법

대상 모듈의 TypeSpec(`.tsp`)·JSON Schema·공개 인터페이스 계약을 대조하여 Breaking 변경, 책임 침범, 암묵적 결합 지점을 식별하고 수정 근거를 구조화된 Finding으로 정리합니다.

#### 검증 기준

- 모든 계약 지적 항목에 대상 파일 경로와 스키마 근거가 첨부되어 있는가
- Breaking 변경 여부를 명확히 분류했는가

---

### SKILL-DEPENDENCY-ANALYSIS — 의존성 방향 및 순환 참조 분석

```yaml meta schema=skill-spec
id: SKILL-DEPENDENCY-ANALYSIS
name: 의존성 방향 및 순환 참조 분석
domain: architecture-governance
version: 1.0.0
status: active
requiredTools:
  - dependency-checker
```

#### 수행 방법

패키지·레이어 간 import 그래프를 점검하여 L1 코어가 L2 런타임에 역의존하거나 L2 프로덕션 모듈이 Eval 전용 패키지에 결합된 경로를 검출합니다.

#### 검증 기준

- 레이어 경계 위반(L1→L2, 프로덕션→Eval)이 0건인지 확인했는가
- 순환 의존성 및 고립 모듈 여부를 리포트에 포함했는가
