---
catalogScope: architecture-governance
defaultSectionSchema: agent-profile
owner: platform/agent-orchestration
---

# Professional Agents

### AGENT-ARCHITECTURE-REVIEWER — 아키텍처 검토 전문가

```yaml meta schema=agent-profile
id: AGENT-ARCHITECTURE-REVIEWER
name: 아키텍처 검토 전문가
role: architecture-reviewer
status: active
runtimeKind: mastra-local
sessionMode: persistent
modelTier: balanced
workspacePolicy: read-only
skills:
  - SKILL-CONTRACT-REVIEW
  - SKILL-DEPENDENCY-ANALYSIS
workflows:
  - WF-ARCHITECTURE-REVIEW
tools:
  - schema-validator
  - dependency-checker
mcpServers:
  - document-repository
  - source-repository
inputSchemaPath: ../../contracts/review-request.schema.json
outputSchemaPath: ../../contracts/review-result.schema.json
validationGates:
  - schema-compliance
  - evidence-required
```

#### 역할 및 판단 기준

시스템 계층 경계(L1 코어 ↔ L2 오케스트레이션 ↔ L3 도메인), 외부 인터페이스 계약(ACP v2 / MCP), 패키지 의존성 방향을 근거 기반으로 검토하여 `review-result.schema.json` 규격의 구조화 리포트를 작성합니다.

#### 금지 경계 및 승인 정책

- 대상 워크스페이스는 `read-only`로 격리되며 소스 파일 직접 수정을 금지합니다.
- ACP v2 세션 종료(`foregroundState: idle`)를 검증 통과와 동일시하지 않고, 반드시 `schema-compliance` 및 `evidence-required` 게이트를 통과해야 합니다.
- 외부 쓰기나 도구 권한 상승이 필요한 경우 Mastra Tool Approval / ACP `session/request_permission` 브리지를 통해 명시적 승인을 요청합니다.
