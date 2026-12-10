---
title: Marker Profile & Schema Reference
---

# [[MarkerAndSchemaReference]]

[interface-spec.marker-profile.json](../../config/interface-spec.marker-profile.json)과 [profile.json](../../config/profile.json)에서 정의한 마커 표면(Surface) 및 계층 소유권 매핑표입니다. 상위 개요는 [Spec Ops Hub](../README.md)를 확인하세요.

## 마커 표면 구분 (`doc` vs `both` vs `code`)

| 마커명 | Surface | Source | Purpose | 비고 |
| --- | --- | --- | --- | --- |
| `specDomain` | `doc` | `frontmatter` | `identity` | TS 코드에서 `@specDomain` 사용 금지 (`TTSC-DOC-DOC-ONLY-MARKER`) |
| `defaultSectionSchema` | `doc` | `frontmatter` | `classification` | 하위 섹션 기본 레시피 지정 |
| `oaSpecPath` | `doc` | `frontmatter` | `classification` | 연결된 `main.tsp` 정본 상대 경로 |
| `owner` | `doc` | `frontmatter` | `classification` | 명세 소유 팀 |
| `id` | `both` | `section` | `identity` | 정규식 `^IF-\d{3,}$` 불변 인터페이스 ID |
| `status` | `both` | `section` | `classification` | `draft\|review\|active\|deprecated` (`writable: true`) |
| `protocol` | `both` | `section` | `classification` | `http-rest\|in-process-fetch\|mock-fetch\|hybrid` |
| `operationId` | `both` | `section` | `classification` | OpenAPI 3.2 `operationId` 1:1 패리티 키 |
| `transportPolicy` | `both` | `section` | `constraint` | 2-hop 전파 제약 (`swappable\|zero-socket-capable\|http-only`) |
| `errorContract` | `both` | `section` | `constraint` | 2-hop 전파 제약 (에러 엔벨로프 계약) |
| `designRationale` | `both` | `section` | `rationale` | 1-hop 비전파 설계 근거 |
| `slaMs` | `both` | `section` | `metric` | 응답 지연시간 상한(ms), `aggregation: max` |
| `scenarios` | `both` | `section` | `classification` | Layer 1.5 `#### 검증 시나리오` 불릿에서 자동 수집 (`to: scenarios`) |
| `implementsInterface` | `code` | `code` | `code-edge` | 코드 심볼 → `IF-*` 구현 엣지 (레시피 제외) |
| `swapsTransport` | `code` | `code` | `code-edge` | 전송 레지스트리 → 프로토콜 스왑 엣지 (레시피 제외) |

## 컴파일된 레시피와 레지스트리

- 컴파일된 레시피: [interface-spec.recipe.json](../../schemas/interface-spec.recipe.json)
- 체크섬 레지스트리: [registry.json](../../schemas/registry.json)
- 관련 명세: [Authoring Interface Spec](../specs/authoring-interface-spec.md), [Protocol Transport Spec](../specs/protocol-transport-spec.md)

---

## Backlinks

### Referenced By

- [[SpecOpsHub]] → docs/README.md:16

### Implemented By

- authoring-service-bridge.ts (module) → src/authoring-service-bridge.ts:1

