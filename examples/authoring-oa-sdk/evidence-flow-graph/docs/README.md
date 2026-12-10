# Evidence Flow Relationship Graph Hub

`evidence-flow` 프로젝트의 Flow DSL v2.2 모델과 Purpose/Obligation/Runtime 증거 관계를 `md-meta-core` 정형 레시피로 기술하고 `spec-platform`을 통해 미싱링크를 자동 검증하는 그래프 허브입니다.

- 원천 Flow DSL 참조: [support-ticket-routing.flow](../specs/support-ticket-routing.flow)
- 도메인 프로필 정본: [profile.json](../config/profile.json)
- 레시피 레지스트리: [registry.json](../schemas/registry.json)

## 그래프 문서 목록

1. **노드 및 포트 계약 (`ef-node`)**: [Support Ticket Nodes](./flows/support-ticket-nodes.md)
2. **간선 및 가드 라우팅 (`ef-edge`)**: [Support Ticket Edges](./flows/support-ticket-edges.md)
3. **저장소 · FSM 레지스터 (`ef-store-fsm`)**: [Support Ticket Store & FSM](./flows/support-ticket-fsm-store.md)
4. **목적 · 의무 증거 바인딩 (`ef-evidence-binding`)**: [Support Ticket Evidence Bindings](./flows/support-ticket-evidence.md)
