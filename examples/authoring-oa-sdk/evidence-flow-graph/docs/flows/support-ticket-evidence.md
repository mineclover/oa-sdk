---
flowModule: support-ticket-routing
defaultSectionSchema: ef-evidence-binding
owner: evidence-flow/graph-ops
---

# Support Ticket Purpose & Obligation Bindings (`ef-evidence-binding`)

Flow 노드·간선과 원천 아티팩트 사이의 목적 및 구현 의무 바인딩입니다.

### EFB-SUPPORT-PURPOSE — Purpose Sidecar Alignment

```yaml meta schema=ef-evidence-binding
id: EFB-SUPPORT-PURPOSE
bindingKind: purpose
targetNodes:
  - EFN-START
  - EFN-CLASSIFIER
  - EFN-CHAT-AGENT
  - EFN-EMAIL-DESK
  - EFN-PHONE-LINE
  - EFN-RESPONDER
  - EFN-ESCALATION
  - EFN-END
  - EFS-AUDIT-STORE
  - EFS-TICKET-LIFECYCLE
targetEdges:
  - EFE-TICKET-TO-CLS
  - EFE-CLS-TO-CHAT
  - EFE-CLS-TO-EMAIL
  - EFE-CLS-TO-PHONE
  - EFE-CHAT-TO-RESP
  - EFE-EMAIL-TO-RESP
  - EFE-PHONE-TO-RESP
  - EFE-CLS-RAW-TO-AUDIT
  - EFE-CLS-RAW-TO-ESC
  - EFE-RESP-TO-END
  - EFE-ESC-TO-END
  - EFE-AUDIT-WRITE
sourceArtifact: ../../specs/support-ticket-routing.flow
assuranceLevel: record_verified
verdict: pass
status: active
```

원천 Flow DSL 정의는 [support-ticket-routing.flow](../../specs/support-ticket-routing.flow)와 일치하며 모든 채널 분기 설명을 `PurposeDocument`로 투영합니다.

#### 검증 시나리오

- channel-chat-primary-pathway
- channel-email-secondary-pathway
- channel-phone-fallback-pathway

### EFB-SUPPORT-OBLIGATION — Escalation & Audit Preservation

```yaml meta schema=ef-evidence-binding
id: EFB-SUPPORT-OBLIGATION
bindingKind: obligation
targetNodes:
  - EFN-CLASSIFIER
  - EFN-ESCALATION
  - EFS-AUDIT-STORE
targetEdges:
  - EFE-CLS-RAW-TO-AUDIT
  - EFE-CLS-RAW-TO-ESC
  - EFE-ESC-TO-END
  - EFE-AUDIT-WRITE
sourceArtifact: ../../specs/support-ticket-routing.flow
assuranceLevel: record_verified
verdict: pass
status: active
```

원천 계약 [support-ticket-routing.flow](../../specs/support-ticket-routing.flow)의 `raw` 감사 보존 불변식 및 긴급 에스컬레이션(`Priority.urgent`) 의무를 검증합니다.

#### 검증 시나리오

- priority-urgent-escalation-side-effect
- raw-ticket-audit-untouched-preservation
