---
title: Interface Management System Overview
---

# [[InterfaceManagementOverview]]

TypeSpec 기반 API 계약 단일 정본, Markdown Section-YAML 인터페이스 명세, 그리고 런타임 프로토콜 스왑 전송 계층을 하나로 묶는 인터페이스 관리 아키텍처입니다.

## 3계층 정본 통합 구조

1. **API 계약 계층 (TypeSpec 및 OpenAPI 3.2)**: HTTP 경로, 요청/응답 스키마, 오퍼레이션 식별자를 단일 모델로 선언하고 타입 안전한 클라이언트와 라우터를 자동 생성합니다.
2. **인터페이스 명세 계층 (Markdown Section-YAML 및 공유 마커 프로필)**: 각 오퍼레이션(`IF-001`..`IF-005`)과 전송 어댑터(`IF-006`..`IF-008`)에 프로토콜 정책, 에러 계약, 지연시간 상한, 검증 시나리오 목록을 선언해 기계 검증과 문서 가독성을 동시에 보장합니다.
3. **코드 그래프 및 런타임 실행 계층 (TSDoc 마커 및 프로토콜 레지스트리)**: 구현 심볼이 어느 인터페이스 체크포인트를 구현하고 어떤 전송 계층을 교체하는지 양방향 백링크와 호출 지표로 추적합니다.

## 프로토콜 교체 및 장애 우회 설계 원칙

- **단일 클라이언트 인스턴스 불변성**: 생성된 API 클라이언트는 생성 시점에 프록시 전송 계층 하나만 주입받고, 실행 중 백엔드 프로토콜(인메모리 목, 무소켓 인프로세스 그래프 DB, 실제 HTTP 서버)을 핫스왑합니다.
- **자동 장애 우회(Failover)**: 주 전송 계층이 일시적 장애 상태(`502`, `503`, `504`)를 반환하거나 네트워크 예외를 발생시키면 지정된 폴백 순서에 따라 정상 전송 계층으로 즉시 전환하고 우회 이력을 메트릭으로 남깁니다.
- **표준 피드백 정규화**: `422` 입력 검증 오류를 비롯한 모든 실패 응답은 도메인 중립 에러 정규화기로 전달해 사용자 UI 배너와 필드별 수정 가이드로 일관되게 변환합니다.

## 관련 문서

- [Spec Ops Hub](../README.md)
- [Authoring Interface Spec](../specs/authoring-interface-spec.md)
- [Protocol Transport Spec](../specs/protocol-transport-spec.md)
- [Spec Pipeline Ops Runbook](../engineering/spec-pipeline-ops-runbook.md)
- [Marker & Schema Reference](../reference/marker-and-schema-reference.md)

---

## Backlinks

### Referenced By

- [[SpecOpsHub]] → docs/README.md:11

### Implemented By

- InterfaceCatalogRegistry → src/interface-registry.ts:109
- interface-registry.ts (module) → src/interface-registry.ts:1
- model-routing.ts (module) → src/model-routing.ts:1

