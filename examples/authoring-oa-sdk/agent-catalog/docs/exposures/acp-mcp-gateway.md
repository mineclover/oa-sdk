---
catalogScope: architecture-governance
defaultSectionSchema: service-exposure
owner: platform/agent-orchestration
---

# ACP v2 & MCP Service Exposure Bindings

### EXP-ARCH-REVIEW-GATEWAY — 아키텍처 검토 전문가 ACP v2 + MCP 공개 게이트웨이

```yaml meta schema=service-exposure
id: EXP-ARCH-REVIEW-GATEWAY
name: 아키텍처 검토 전문가 ACP v2 + MCP 공개 게이트웨이
status: active
targetAgent: AGENT-ARCHITECTURE-REVIEWER
targetWorkflows:
  - WF-ARCHITECTURE-REVIEW
acpEnabled: true
acpProtocolVersion: v2-preview
acpCapabilities:
  - session.resume
  - signals.steer
  - permission.bridge
mcpEnabled: true
mcpTransport: streamable-http
mcpExposedTools:
  - list_agents
  - get_agent
  - call_agent
  - run_architecture_review
permissionBridgeMode: permission-bridge
```

#### 노출 및 매핑 규약

외부 클라이언트는 Mastra MCP Server(`list_agents` / `get_agent`)로 `AGENT-ARCHITECTURE-REVIEWER`와 `WF-ARCHITECTURE-REVIEW`의 입출력 계약을 발견한 뒤, 정형 일회성 실행은 MCP `run_architecture_review`로 호출하고 지속형 협업·실행 중 개입(`Signals`)·상태 구독(`Thread Streams`)이 필요한 경우 동일 `targetAgent` ID를 키로 ACP v2 `session/new` · `session/resume` 세션에 바인딩합니다.
