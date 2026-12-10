---
flowModule: support-ticket-routing
defaultSectionSchema: ef-store-fsm
owner: evidence-flow/graph-ops
---

# Support Ticket Store & FSM Register (`ef-store-fsm`)

감사 저장소(`store`)와 티켓 처리 수명주기 FSM(`register`)을 정의합니다. 허브: [Hub](../README.md)

### EFS-AUDIT-STORE — Persistent Audit Log Store

```yaml meta schema=ef-store-fsm
id: EFS-AUDIT-STORE
storeKind: store
scope: persistent
ownerNode: EFN-CLASSIFIER
status: active
```

#### 상태 불변식

- 감사 원문은 분류기(`EFN-CLASSIFIER`)에서 write 간선(`EFE-AUDIT-WRITE`)이 선행된 후에만 조회합니다.
- 민감 원문은 무변환(untouched) 상태로 보존합니다.

### EFS-TICKET-LIFECYCLE — Ticket Routing Lifecycle FSM

```yaml meta schema=ef-store-fsm
id: EFS-TICKET-LIFECYCLE
storeKind: register
scope: session
ownerNode: EFN-CLASSIFIER
initialState: open
states:
  - open
  - triaged
  - resolved
  - escalated
finalStates:
  - resolved
  - escalated
allowedTransitions:
  - open->triaged
  - triaged->resolved
  - triaged->escalated
status: active
```

#### 상태 불변식

- 모든 선언 상태(`open`, `triaged`, `resolved`, `escalated`)는 `initialState: open`에서 도달 가능해야 합니다.
- 종료 상태(`resolved`, `escalated`)를 제외한 모든 상태는 최소 1개 이상의 진출 전이를 가져야 합니다.
