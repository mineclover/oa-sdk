# Mastra + ACP v2 + MCP + `md-meta` 범용 전문 에이전트 오케스트레이션 개념 정본

**Mastra Runtime**을 전문 에이전트의 실행 호스트로, **ACP v2**를 외부 활성화·제어·관측 인터페이스로, **MCP (2026-07-28)**를 전문 업무 발견·직접 호출·도구 접근 인터페이스로 결합하고, 이 위의 **정적 전문성·계약·노출 매핑을 `md-meta` + 단일 TypeSpec(`.tsp`) SSOT로 표준화**하는 4-평면(4-Plane) 범용 아키텍처 가이드입니다.

- 기존 오케스트레이션 운영 세트: [시스템 아키텍처](./orchestration-architecture.md) · [서버 운영](./orchestration-server-operations.md) · [에이전트 운영](./orchestration-agent-operations.md) · [평가 기준선](./orchestration-eval-benchmarks.md)
- 실증 참조 워크스페이스 (0-에러 검증 완료): [`examples/authoring-oa-sdk/agent-catalog`](../../examples/authoring-oa-sdk/agent-catalog/README.md) · [agent-catalog.tsp](../../examples/authoring-oa-sdk/agent-catalog/tsp/agent-catalog.tsp) · [architecture-review.procedure.json](../../examples/authoring-oa-sdk/agent-catalog/blueprints/architecture-review.procedure.json)
- 코어 계약 & 트랜스포트 구현: [blueprint.ts](../../packages/authoring-kit/src/blueprint.ts) · [transports.ts](../../packages/authoring-kit/src/transports.ts) · [procedure-dag-compiler.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/procedure-dag-compiler.ts)

---

## 1. 4-평면(4-Plane) 개념 모델: 무엇을 어디에 두는가

핵심 설계 원칙은 **① 선언적 전문성·계약(정적)**, **② 외부 프로토콜 인터페이스(ACP v2 + MCP)**, **③ 실행 런타임(Mastra)**, **④ 결정적 검증·봉인(게이트 + SpecVault)** 네 평면을 엄격히 분리하는 것입니다.

```mermaid
flowchart TB
    subgraph P1["Plane 1. 선언적 정의 · 거버넌스 (md-meta + 단일 .tsp SSOT + SpecVault)"]
        MD1["skill-spec (SKILL-*)<br/>수행 방법 · 검증 기준"]
        MD2["workflow-contract (WF-*)<br/>ProcedureBlueprint · 승인/검증 게이트"]
        MD3["agent-profile (AGENT-*)<br/>Role · Instructions · Policy · Schema Refs"]
        MD4["service-exposure (EXP-*)<br/>MCP 발견 ↔ ACP v2 세션 매핑"]
        MD4 -->|section-ref| MD3 & MD2
        MD3 -->|section-ref| MD1 & MD2
    end

    subgraph P2["Plane 2. 외부 서비스 인터페이스 (프로토콜 경계)"]
        ACP["ACP v2 Adapter (추가 구현 · JSON-RPC 2.0 / STDIO)<br/>Control · Session State · Interaction · Replay · Permission Bridge"]
        MCP["Mastra MCP Server (MCP 2026-07-28 · Streamable HTTP / STDIO)<br/>list_agents · get_agent · call_agent · Featured Workflows"]
    end

    subgraph P3["Plane 3. Mastra Agent Runtime (실행 엔진)"]
        AC["AgentController<br/>지속형 Session · Run State · Tool Approvals · Thread"]
        SIG["Signals (실행 중 개입) · Thread Streams (지속 상태 구독)"]
        CORE["Agents · Workflows/DAG (stageKind: agent-delegate) · Skills · Workspace · Memory/Storage"]
        EXT["MCPClient (외부 도구) · External ACP Agent (@mastra/acp 위임)"]
        AC <--> SIG <--> CORE
        CORE --> EXT
    end

    subgraph P4["Plane 4. 결정적 검증 · 무결성 · 버전 관리 (완료 ≠ 정확성)"]
        GATE["5-Gate / MissingLinkGate / Agent Validation Gates<br/>executeAgentDelegationTransport (completed && validationPassed && idle)"]
        VAULT["hash-spec/v1 (rh3: / b3:) · SpecVault (draft/<runId> -> main) · Langfuse"]
    end

    P1 -->|컴파일 · 검증 · 바인딩| P2 & P3
    P2 <--> P3
    P3 --> P4
    P4 -.->|회귀 · IR Diff · 영향도| P1
```

---

## 2. `md-meta` 포맷 적합성 판정: 써야 하는 영역 vs 쓰면 안 되는 영역

> **결론**: `md-meta` (+ `@oa-sdk/authoring-kit/compiler`의 단일 `.tsp` SSOT)는 전문 에이전트 시스템의 **Plane 1(정적 정의·계약·노출 매핑·거버넌스)**에 매우 높은 적합성을 가집니다. 반면 **Plane 2·3의 실시간 세션 상태와 RPC 수명주기**는 절대 `md-meta`에 저장하지 않습니다.

### 2.1 `md-meta`를 적극 사용해야 하는 영역 (Plane 1)

| 대상 개념 | `md-meta` 레시피 ([agent-catalog.tsp](../../examples/authoring-oa-sdk/agent-catalog/tsp/agent-catalog.tsp)) | `md-meta` 적용 시 즉시 얻는 이점 |
| :--- | :--- | :--- |
| **Skill 정의** | `skill-spec` (`SKILL-*`) | 구조화 메타(`domain`, `version`, `requiredTools`)와 Axis A 산문(`#### 수행 방법`, `#### 검증 기준`)을 한 문서에서 이중 소유 없이 관리 |
| **Workflow 계약** | `workflow-contract` (`WF-*`) | `blueprintPath`(`role=resource-path`)로 실존 `*.procedure.json`을 검증하고 `approvalPolicy`, `featuredMcpTool`, `validationGates` 고정 |
| **전문 Agent 정의** | `agent-profile` (`AGENT-*`) | `skills`/`workflows`/`subagents`는 `section-ref`, 입출력 JSON Schema는 `resource-path`로 기동 전 `meta check --strict`에서 깨진 참조 0건 강제. 지침은 `#### 역할 및 판단 기준`(`instructionsProse`), 정책은 `#### 금지 경계 및 승인 정책`(`policyNotes`)으로 Axis A 수집 |
| **MCP ↔ ACP v2 공개 매핑** | `service-exposure` (`EXP-*`, `graphRole=root-observer`) | ACP 표준에 없는 **"MCP에서 발견한 `agentId`/`workflowId`를 어떤 ACP v2 세션·Capability·권한 브리지에 연결할지"**를 1급 `section-ref` 계약으로 명시 |
| **변경 영향도 & 버전 관리** | `hash-spec/v1` + `SpecVault` | `RapidHash V3`(`rh3:`) 섹션 단위 변경 추적, `.tsp` IR Diff(`--reject-breaking`)로 에이전트 계약 Breaking 차단, `analyzeVaultImpact`로 특정 스킬 변경 시 영향받는 에이전트·노출 게이트웨이 역추적 |

### 2.2 `md-meta`에 넣으면 안 되는 영역 (Plane 2·3 런타임 경계)

| 영역 | 부적합 이유 | 올바른 담당 계층 |
| :--- | :--- | :--- |
| **ACP v2 실시간 Session 상태** (`idle` · `running` · `requires_action` · `unknown`) | 초당 다회 갱신되는 전경/배경 상태 머신으로 파일 기반 Markdown에 부적합 | ACP Adapter `Entity/State Manager` + Mastra `AgentController` |
| **ID 기반 Upsert 엔티티** (`messageId`, `toolCallId`, `planId`, `terminalId`, `subagent sessionId`) | RPC 스트리밍·재접속 재생(Replay) 대상 | ACP Adapter `Replay Manager` + Mastra `Storage` / `Thread Streams` |
| **실행 중 추가 지시 큐 & 활성 승인 핸들** | 프로세스 내 이벤트 루프와 비동기 시그널 동기화 필요 | Mastra `Signals` + `AgentController` Tool Approval + ACP `Permission Bridge` |

> **예외(이미 검증된 패턴)**: 장시간 비동기 사람 검토 원장(`05-feedback-queue.md` 등 `md-hitl-ledger`)처럼 **명시적 `suspend` → 사람 편집 → `resume` → `sync`/`verify`** 경계를 거치는 체크포인트 산출물은 `.md` 기반 HITL 인터페이스로 안전하게 결합할 수 있습니다.

---

## 3. 설치된 `@mastra/core@1.89.0` 실측 기능 대조 & 추가 구현 경계

2026-12-10 현재 본 저장소에 설치된 `@mastra/core@1.89.0` 타입 정의를 직접 검증한 결과입니다.

| 기능 영역 | 현재 저장소 상태 | 비고 및 구현 경계 |
| :--- | :--- | :--- |
| **`AgentController` & `Session`** | **설치됨** (`@mastra/core/agent-controller`) | `AgentController`, `Session`, `AgentControllerWireEvent`, `PermissionPolicy`, `ActiveToolState`, `ActiveSubagentState`, `askUserTool`, `submitPlanTool` 내장 |
| **`Signals`** | **설치됨** (`@mastra/core/signals`) | `SignalProvider`, `WebhookSignalProvider`, `TaskSignalProvider`, `GoalSignalProvider`, `TimeSignalProvider`, `createSignal` 내장 |
| **`Workspace` & `Skills`** | **설치됨** (`@mastra/core/workspace`) | `LocalFilesystem`, `LocalSandbox`, `MountManager`, `WorkspaceSkills`, `LocalSkillSource`, `VersionedSkillSource`, `createSkillTools`, `detectIsolation` 내장 |
| **내장 MCP Server 기반** | **설치됨** (`@mastra/core/mcp`) | `MCPServerBase`가 **MCP 2026-07-28 (`mcpVersion: 2`)** 기반 `startHTTP`(Streamable HTTP) 및 `startStdio` 지원 (`startSSE`는 deprecated) |
| **범용 DAG 위임 계약 (`agent-delegate`)** | **구현 완료** (`@oa-sdk/authoring-kit` + `procedure-dag-compiler.ts`) | `StageKind = 'agent-delegate'`, `AgentDelegationBridge`, `executeAgentDelegationTransport`, 커스텀 CLI/MCP 바이너리·서버 플러그인 지원 완료 |
| **외부 ACP Agent 소비 (`@mastra/acp`)** | **미설치 (선택 의존)** | 외부 ACP 에이전트(Claude Code, Codex 등)를 하위 에이전트로 붙일 때 `@mastra/acp`를 추가하고 `AgentDelegationBridge`로 연결 |
| **범용 ACP v2 Server Adapter** | **추가 구현 대상** | 기존 Mastra Code ACP 서버는 v1 구현체이며 ACP v2는 Preview 단계. 별도 어댑터 패키지로 격리 구현 권장 |

---

## 4. ACP v2 Adapter & 범용 위임 시 반드시 지켜야 할 4대 의미 불변식

1. **입력 수락 ≠ 메시지 삽입 완료**: ACP v2 `session/prompt` 성공 응답은 Mastra 입력 큐에 넣은 시점이 아니라 **실제 대화 스레드에 메시지가 삽입된 이후**에만 반환해야 합니다.
2. **취소 수신 ≠ 실행 종료 / Thread 복원 ≠ Run 복원**: `session/cancel` 수신과 실제 실행 중지 완료를 분리하고, `session/resume` 시 저장된 `Thread` 복원과 활성 `Run`·승인 상태 복원을 혼동하지 않습니다.
3. **ACP Capability 선언 ≠ 실제 보안 격리**: `agent-profile`의 `workspacePolicy`(`read-only` / `isolated-write` / `workspace-write`)와 도구 권한은 반드시 Mastra `Workspace`/`Sandbox` 및 `assertSafeArtifactIsolationPath()` 실행 계층에서 강제합니다.
4. **실행 종료 ≠ 검증 통과 (`completed !== passed`)**: [transports.ts](../../packages/authoring-kit/src/transports.ts)의 `executeAgentDelegationTransport()`는 `completed && validationPassed && (foregroundState === undefined || foregroundState === 'idle')` 3조건을 모두 만족할 때만 스테이지 통과(`passed: true`)로 판정합니다.

---

## 5. 범용 오케스트레이션 연결 패턴 (`ProcedureBlueprint` + `agent-delegate`)

도메인 고정 열거형 없이 어떤 CLI, MCP 서버, Mastra 로컬 에이전트, 외부 ACP v2 에이전트도 동일한 DAG 청사진에 조합할 수 있습니다.

- **커스텀 CLI / MCP 플러그인**: `CliStageSpec.binary`와 `McpStageSpec.server`는 임의 식별자 문자열을 허용하며, `ProcedureDagRuntime.startProcedureDag({ cliBinaryPaths, mcpServerPaths })`로 실행 번들을 주입합니다.
- **전문 에이전트 위임 (`stageKind: "agent-delegate"`)**: [architecture-review.procedure.json](../../examples/authoring-oa-sdk/agent-catalog/blueprints/architecture-review.procedure.json)처럼 `agentId`, `protocol`(`mastra-local` | `acp-v2` | `mcp-agent`), `sessionMode`(`ephemeral` | `persistent`), `workspacePolicy`, `validationGates`, `approvalGate: "hitl"`을 선언하고 `startProcedureDag({ agentBridge })`로 실행합니다.
- **실증 검증**: `examples/authoring-oa-sdk/agent-catalog/` 워크스페이스는 단일 `.tsp` 컴파일(18종 산출물, 0 드리프트) · `meta check --strict`(0 에러 · 0 경고) · `meta graph --broken`(0 깨진 엣지) · `blueprint validate` · `guide check` · `pins verify`를 모두 통과한 상태로 유지됩니다.
