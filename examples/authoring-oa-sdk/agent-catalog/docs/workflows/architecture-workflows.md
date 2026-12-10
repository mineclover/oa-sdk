---
catalogScope: architecture-governance
defaultSectionSchema: workflow-contract
owner: platform/agent-orchestration
---

# Architecture Review Workflows

### WF-ARCHITECTURE-REVIEW — 아키텍처 검토 위임 및 검증 절차

```yaml meta schema=workflow-contract
id: WF-ARCHITECTURE-REVIEW
name: 아키텍처 검토 위임 및 검증 절차
status: active
executionKind: procedure-dag
blueprintPath: ../../blueprints/architecture-review.procedure.json
approvalPolicy: hitl
featuredMcpTool: run_architecture_review
validationGates:
  - schema-compliance
  - evidence-required
```

#### 절차 요약

1단계에서 `AGENT-ARCHITECTURE-REVIEWER`에 읽기 전용 워크스페이스 정책으로 검토를 위임하고, 실행 종료 후 `schema-compliance`와 `evidence-required` 결정적 검증 게이트를 통과한 결과만 HITL 승인 게이트로 넘깁니다.
