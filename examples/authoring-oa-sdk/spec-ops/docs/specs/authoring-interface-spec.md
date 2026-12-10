---
title: Authoring API Interface Specification
specDomain: authoring-api
defaultSectionSchema: interface-spec
oaSpecPath: ../../typespec/main.tsp
owner: platform-interface-team
sectionDefaults:
  status: active
  protocol: hybrid
  transportPolicy: swappable
---

# [[AuthoringInterfaceSpec]]

`/api/author/*` 도메인의 5개 핵심 API 오퍼레이션을 Section-YAML 규격(`interface-spec`)으로 정의한 인터페이스 명세 정본입니다. 상위 아키텍처는 [Interface Management Overview](../design/interface-management-overview.md), 전송 계층 규격은 [Protocol Transport Spec](./protocol-transport-spec.md), 운영 절차는 [Spec Pipeline Ops Runbook](../engineering/spec-pipeline-ops-runbook.md)을 참조하세요.

### IF-001 — 작성 카탈로그 조회

```yaml meta schema=interface-spec
id: IF-001
operationId: getAuthoringCatalog
errorContract: ApiEnvelope<500>
designRationale: 초기 화면 로드 시 테이블 스키마·참조 옵션·기존 항목 목록을 단일 왕복으로 제공해 UI 렌더링 지연을 최소화합니다.
slaMs: 300
```

#### 검증 시나리오

- happy-path
- fault-503-failover

#### 검증 메모

목 전송(`mock-memory`), 0-소켓 인프로세스 그래프 DB(`bun-graph-db-in-process`), 라이브 HTTP(`http-live`) 전 구간에서 `atomic_notes` 테이블 정의를 동일하게 반환하는지 확인합니다.

### IF-002 — 작성 항목 단건 조회

```yaml meta schema=interface-spec
id: IF-002
operationId: getAuthoringItem
errorContract: ApiEnvelope<404|500>
designRationale: 식별자 기준 단건 재조회 경로를 분리해 목록 캐시와 무관하게 최신 속성·마크다운 본문을 읽어옵니다.
slaMs: 250
```

#### 검증 시나리오

- happy-path

#### 검증 메모

존재하지 않는 ID 조회 시 `404` 표준 에러 엔벨로프 반환 계약을 유지합니다.

### IF-003 — 작성 항목 저장 및 자동 채번

```yaml meta schema=interface-spec
id: IF-003
operationId: saveAuthoringItem
errorContract: ValidationErrorEnvelope<422>
designRationale: 저장 시점의 필수 필드 검증 422 응답을 bun-graph-db/feedback 정규화기와 결합해 필드별 한국어 가이드를 생성합니다.
slaMs: 500
```

#### 검증 시나리오

- happy-path
- validation-422-recovery
- fault-503-failover

#### 검증 메모

1차 요청에서 `attributes.kind` 누락으로 `422`를 수신한 뒤, 피드백 정규화 결과를 반영해 재요청하면 `200`으로 `NOTE-0002`가 저장되는 복구 시퀀스를 통과해야 합니다.

### IF-004 — 규칙 기반 키 사전 채번

```yaml meta schema=interface-spec
id: IF-004
operationId: allocateAuthoringKey
transportPolicy: zero-socket-capable
errorContract: ApiEnvelope<400|404>
designRationale: 저장 전 미리보기·폼 자동 채움 단계에서 원자적 식별자 규칙에 맞는 후보 키를 즉시 발급합니다.
slaMs: 200
```

#### 검증 시나리오

- happy-path

#### 검증 메모

규칙 코드(`ATOMIC_NOTE` 등)와 다음 순번 키 문자열(`NOTE-xxxx`) 반환 형식을 검증합니다.

### IF-005 — 키 규칙 무결성 검증

```yaml meta schema=interface-spec
id: IF-005
operationId: verifyAuthoringKey
transportPolicy: zero-socket-capable
errorContract: KeyVerificationResult<200>
designRationale: 위치 토큰 오염(SLOT/EP 등)을 서버 및 목 환경에서 동일하게 사전 차단해 키 체계 일관성을 보장합니다.
slaMs: 150
```

#### 검증 시나리오

- happy-path

#### 검증 메모

`NOTE-SLOT-01` 입력 시 `valid: false`와 `ATOMIC_POSITIONAL_KEY_POLLUTION` 이슈 코드를 반환하는지 대조합니다.

---

## Backlinks

### Referenced By

- [[SpecOpsHub]] → docs/README.md:13

### Implemented By

- AuthoringInterfaceBridge (IF-001) → src/authoring-service-bridge.ts:270
- InterfaceCatalogRegistry → src/interface-registry.ts:109
- authoring-service-bridge.ts (module) → src/authoring-service-bridge.ts:1

