---
flowModule: support-ticket-routing
defaultSectionSchema: ef-node
sourceDsl: ../../specs/support-ticket-routing.flow
owner: evidence-flow/graph-ops
---

# Support Ticket Routing Nodes (`ef-node`)

문의 분류 및 멀티 채널 응답 흐름을 구성하는 경계·계산 노드 목록입니다. 허브: [Hub](../README.md)

### EFN-START — Ingress Boundary

```yaml meta schema=ef-node
id: EFN-START
dslName: START
nodeKind: boundary
status: active
outPorts:
  - ticket
sensitivity: internal
```

#### 역할 요약

외부 고객 문의 입력(`Origin<Ticket>`)이 SupportDesk 플로우로 진입하는 시작 경계입니다.

#### 포트 계약

- `ticket`: 원시 고객 문의 티켓 입력 경계 포트

### EFN-CLASSIFIER — Ticket Classifier

```yaml meta schema=ef-node
id: EFN-CLASSIFIER
dslName: Classifier
nodeKind: node
status: active
inPorts:
  - ticket
outPorts:
  - summary
  - raw
sensitivity: internal
```

#### 역할 요약

유입된 고객 문의를 요약(`summary`)으로 변환하는 동시에 감사/에스컬레이션용 원문(`raw`)을 보존 분기합니다.

#### 포트 계약

- `ticket`: 진입 티켓 수신
- `summary`: 변환된 요약 페이로드 출력
- `raw`: 원문 무변환(untouched) 전달 출력

### EFN-CHAT-AGENT — Chat Channel Handler

```yaml meta schema=ef-node
id: EFN-CHAT-AGENT
dslName: ChatAgent
nodeKind: node
status: active
inPorts:
  - summary
outPorts:
  - answer
sensitivity: internal
```

#### 역할 요약

기본(`@primary`, weight 60) 채팅 채널 문의를 처리하여 고객 답변 초안을 생성합니다.

#### 포트 계약

- `summary`: 분류기 요약 입력
- `answer`: 채팅 응답 출력

### EFN-EMAIL-DESK — Email Channel Handler

```yaml meta schema=ef-node
id: EFN-EMAIL-DESK
dslName: EmailDesk
nodeKind: node
status: active
inPorts:
  - summary
outPorts:
  - answer
sensitivity: internal
```

#### 역할 요약

보조(`@secondary`, weight 30) 이메일 채널 문의를 처리하여 답변을 작성합니다.

#### 포트 계약

- `summary`: 분류기 요약 입력
- `answer`: 이메일 응답 출력

### EFN-PHONE-LINE — Phone Fallback Handler

```yaml meta schema=ef-node
id: EFN-PHONE-LINE
dslName: PhoneLine
nodeKind: node
status: active
inPorts:
  - summary
outPorts:
  - answer
sensitivity: internal
```

#### 역할 요약

예비(`@fallback`) 유선 전화 채널 문의를 처리하여 답변을 작성합니다.

#### 포트 계약

- `summary`: 분류기 요약 입력
- `answer`: 음성 상담 응답 출력

### EFN-RESPONDER — Unified Customer Responder

```yaml meta schema=ef-node
id: EFN-RESPONDER
dslName: Responder
nodeKind: node
status: active
inPorts:
  - answer
outPorts:
  - reply
sensitivity: public
```

#### 역할 요약

채널별 처리기(`ChatAgent`, `EmailDesk`, `PhoneLine`)의 응답을 팬인(fan-in) 수렴해 최종 고객 회신을 생성합니다.

#### 포트 계약

- `answer`: 채널 핸들러 응답 수신 포트
- `reply`: 최종 고객 회신 출력 포트

### EFN-ESCALATION — Urgent Paging Escalator

```yaml meta schema=ef-node
id: EFN-ESCALATION
dslName: Escalation
nodeKind: node
status: active
inPorts:
  - raw
sideEffectPorts:
  - page
sensitivity: secret
```

#### 역할 요약

긴급(`Priority.urgent`) 조건에서 원문 티켓을 받아 온콜 호출(`side_effect`)을 파생합니다.

#### 포트 계약

- `raw`: 긴급 원문 티켓 입력
- `page`: 외부 온콜 알림 부수효과 포트

### EFN-END — Egress & Side-Effect Boundary

```yaml meta schema=ef-node
id: EFN-END
dslName: END
nodeKind: boundary
status: active
inPorts:
  - reply
  - audit
sideInPorts:
  - page
sensitivity: internal
```

#### 역할 요약

고객 응답(`reply`), 무변환 감사 로그(`audit`), 긴급 에스컬레이션(`page`)이 플로우 외부로 나가는 종료 경계입니다.

#### 포트 계약

- `reply`: 최종 응답 출력 수신
- `audit`: 감사 로그 출력 수신
- `page`: 긴급 에스컬레이션 부수효과 수신
