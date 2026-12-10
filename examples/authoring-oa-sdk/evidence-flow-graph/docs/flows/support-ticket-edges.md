---
flowModule: support-ticket-routing
defaultSectionSchema: ef-edge
owner: evidence-flow/graph-ops
---

# Support Ticket Routing Edges (`ef-edge`)

노드와 저장소 사이의 모든 포트 연결, `switch channel` 친화도, `when` 가드를 정의합니다. 허브: [Hub](../README.md)

### EFE-TICKET-TO-CLS — Ingress to Classifier

```yaml meta schema=ef-edge
id: EFE-TICKET-TO-CLS
edgeKind: dataflow
fromNode: EFN-START
fromPort: ticket
toNode: EFN-CLASSIFIER
toPort: ticket
transformOp: passthrough
status: active
```

#### 전이 근거

시작 경계의 고객 티켓을 분류기 입력 포트로 직접 배선합니다.

### EFE-CLS-TO-CHAT — Classifier to ChatAgent

```yaml meta schema=ef-edge
id: EFE-CLS-TO-CHAT
edgeKind: control_modulator
fromNode: EFN-CLASSIFIER
fromPort: summary
toNode: EFN-CHAT-AGENT
toPort: summary
guardExpr: channel == Channel.chat
affinity: primary
weight: 60
transformOp: transform
status: active
```

#### 전이 근거

`channel == Channel.chat` 기본 우세(`@primary`, weight 60) 분기 경로입니다.

### EFE-CLS-TO-EMAIL — Classifier to EmailDesk

```yaml meta schema=ef-edge
id: EFE-CLS-TO-EMAIL
edgeKind: control_modulator
fromNode: EFN-CLASSIFIER
fromPort: summary
toNode: EFN-EMAIL-DESK
toPort: summary
guardExpr: channel == Channel.email
affinity: secondary
weight: 30
transformOp: transform
status: active
```

#### 전이 근거

`channel == Channel.email` 보조(`@secondary`, weight 30) 분기 경로입니다.

### EFE-CLS-TO-PHONE — Classifier to PhoneLine

```yaml meta schema=ef-edge
id: EFE-CLS-TO-PHONE
edgeKind: control_modulator
fromNode: EFN-CLASSIFIER
fromPort: summary
toNode: EFN-PHONE-LINE
toPort: summary
guardExpr: channel == Channel.phone
affinity: fallback
transformOp: transform
status: active
```

#### 전이 근거

`channel == Channel.phone` 예비(`@fallback`) 분기 경로입니다.

### EFE-CHAT-TO-RESP — ChatAgent to Responder

```yaml meta schema=ef-edge
id: EFE-CHAT-TO-RESP
edgeKind: dataflow
fromNode: EFN-CHAT-AGENT
fromPort: answer
toNode: EFN-RESPONDER
toPort: answer
guardExpr: channel == Channel.chat
transformOp: passthrough
status: active
```

#### 전이 근거

채팅 채널 답변을 통합 응답기(`Responder`) 입력으로 합류합니다.

### EFE-EMAIL-TO-RESP — EmailDesk to Responder

```yaml meta schema=ef-edge
id: EFE-EMAIL-TO-RESP
edgeKind: dataflow
fromNode: EFN-EMAIL-DESK
fromPort: answer
toNode: EFN-RESPONDER
toPort: answer
guardExpr: channel == Channel.email
transformOp: passthrough
status: active
```

#### 전이 근거

이메일 채널 답변을 통합 응답기(`Responder`) 입력으로 합류합니다.

### EFE-PHONE-TO-RESP — PhoneLine to Responder

```yaml meta schema=ef-edge
id: EFE-PHONE-TO-RESP
edgeKind: dataflow
fromNode: EFN-PHONE-LINE
fromPort: answer
toNode: EFN-RESPONDER
toPort: answer
guardExpr: channel == Channel.phone
transformOp: passthrough
status: active
```

#### 전이 근거

전화 채널 답변을 통합 응답기(`Responder`) 입력으로 합류합니다.

### EFE-CLS-RAW-TO-AUDIT — Raw Ticket to Audit Output

```yaml meta schema=ef-edge
id: EFE-CLS-RAW-TO-AUDIT
edgeKind: dataflow
fromNode: EFN-CLASSIFIER
fromPort: raw
toNode: EFN-END
toPort: audit
transformOp: passthrough
status: active
```

#### 전이 근거

분류기의 원문(`raw`)을 변형 없이 감사 로그 종료 경계로 전달합니다.

### EFE-CLS-RAW-TO-ESC — Urgent Escalation Dispatch

```yaml meta schema=ef-edge
id: EFE-CLS-RAW-TO-ESC
edgeKind: dataflow
fromNode: EFN-CLASSIFIER
fromPort: raw
toNode: EFN-ESCALATION
toPort: raw
guardExpr: priority == Priority.urgent
affinity: emergency
transformOp: passthrough
status: active
```

#### 전이 근거

`priority == Priority.urgent` 조건에서 원문 티켓을 에스컬레이션 노드로 분기합니다.

### EFE-RESP-TO-END — Reply Egress

```yaml meta schema=ef-edge
id: EFE-RESP-TO-END
edgeKind: dataflow
fromNode: EFN-RESPONDER
fromPort: reply
toNode: EFN-END
toPort: reply
transformOp: passthrough
status: active
```

#### 전이 근거

통합 응답기의 최종 회신을 외부 응답 경계(`END.reply`)로 출력합니다.

### EFE-ESC-TO-END — Escalation Side-Effect Egress

```yaml meta schema=ef-edge
id: EFE-ESC-TO-END
edgeKind: event_dispatch
fromNode: EFN-ESCALATION
fromPort: page
toNode: EFN-END
toPort: page
guardExpr: priority == Priority.urgent
affinity: emergency
transformOp: passthrough
status: active
```

#### 전이 근거

긴급 온콜 알림 부수효과를 종료 경계(`END.page`)로 내보냅니다.

### EFE-AUDIT-WRITE — Persist Raw Audit Snapshot

```yaml meta schema=ef-edge
id: EFE-AUDIT-WRITE
edgeKind: storage_rw
fromNode: EFN-CLASSIFIER
fromPort: raw
toNode: EFS-AUDIT-STORE
toPort: write
transformOp: passthrough
status: active
```

#### 전이 근거

분류기 원문 티켓을 영구 감사 저장소(`EFS-AUDIT-STORE`)에 기록해 읽기 무결성을 보장합니다.
