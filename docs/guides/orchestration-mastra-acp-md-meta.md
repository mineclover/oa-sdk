# Mastra + ACP v2 + MCP + `md-meta` 범용 전문 에이전트 오케스트레이션 개념 정본

**Mastra Runtime**을 전문 에이전트의 실행 호스트로, **ACP v2**를 외부 활성화·제어·관측 인터페이스로, **MCP (2026-07-28)**를 전문 업무 발견·직접 호출·도구 접근 인터페이스로 결합하고, 이 위의 **정적 전문성·계약·노출 매핑을 `md-meta` + 단일 TypeSpec(`.tsp`) SSOT로 표준화**하는 4-평면(4-Plane) 범용 아키텍처 가이드입니다.

- 기존 오케스트레이션 운영 세트: [시스템 아키텍처](./orchestration-architecture.md) · [서버 운영](./orchestration-server-operations.md) · [에이전트 운영](./orchestration-agent-operations.md) · [평가 기준선](./orchestration-eval-benchmarks.md) · [AOP 인증 & 조합형 게이트웨이](./orchestration-auth-and-gateway.md)
- **횡단 관심사 경계 (AOP)**: 인증(`oa1.*`)·레이트 리미트·단조 권한 축소·감사 로깅은 Plane 1 `md-meta`나 에이전트 비즈니스 로직에 섞지 않고 `@oa-sdk/authoring-kit/aop` · `@oa-sdk/authoring-kit/auth` 애스펙트로 Plane 2/3 경계(MCP · ACP v2 · Studio · Vault · 통합 게이트웨이)에 위빙합니다.
- 실증 참조 워크스페이스 (0-에러 검증 완료): [`examples/authoring-oa-sdk/agent-catalog`](../../examples/authoring-oa-sdk/agent-catalog/README.md) · [agent-catalog.tsp](../../examples/authoring-oa-sdk/agent-catalog/tsp/agent-catalog.tsp) · [architecture-review.procedure.json](../../examples/authoring-oa-sdk/agent-catalog/blueprints/architecture-review.procedure.json)
- 코어 계약 & 구현 모듈: [blueprint.ts](../../packages/authoring-kit/src/blueprint.ts) · [transports.ts](../../packages/authoring-kit/src/transports.ts) · [agent-catalog-loader.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/agent-catalog-loader.ts) · [mastra-mcp-gateway.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-mcp-gateway.ts) · [acp-v2-adapter/index.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-v2-adapter/index.ts) · [acp-client-bridge.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-client-bridge.ts) · [studio-storage.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-storage.ts) · [procedure-dag-compiler.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/procedure-dag-compiler.ts)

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

    subgraph P2["Plane 2. 외부 서비스 인터페이스 (프로토콜 경계 · 구현·검증 완료)"]
        ACP["ACP v2 Server Adapter (src/acp-v2-adapter/* · JSON-RPC 2.0 / STDIO)<br/>Protocol · Session Mapper · Event/Replay · Permission Bridge"]
        MCP["MastraAgentCatalogMcpServer (mastra-mcp-gateway.ts · MCP 2026-07-28)<br/>Streamable HTTP / STDIO · list_agents · get_agent · call_agent · Featured Workflows"]
    end

    subgraph P3["Plane 3. Mastra Agent Runtime (실행 엔진 · 구현·검증 완료)"]
        AC["AgentController + CatalogAgentRuntime (agent-catalog-loader.ts)<br/>지속형 Session · Run State · Tool Approvals · Thread"]
        SIG["Signals (실행 중 개입) · Thread Streams (지속 상태 구독)"]
        CORE["Agents · Workflows/DAG (stageKind: agent-delegate) · Skills · Workspace<br/>studio-storage.ts (LibSQLStore + node:sqlite Two-Store Locking)"]
        EXT["MCPClient (외부 도구) · External ACP Bridge (acp-client-bridge.ts / @mastra/acp)"]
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

## 3. 설치된 패키지 실측 기능 대조 & 구현·검증 완료 현황

2026-12-10 현재 `examples/authoring-oa-sdk/spec-ops-agent-evals/`에 설치된 `@mastra/core@^1.89.0`, `@mastra/acp@^0.4.5`(`@agentclientprotocol/sdk@0.21.1`), `@mastra/libsql@^1.34.0` 기반의 구현·검증 상태입니다.

| 기능 영역 | 현재 저장소 상태 | 비고 및 구현·검증 경계 |
| :--- | :--- | :--- |
| **`AgentController` & `Session` & `CatalogAgentRuntime`** | **구현·검증 완료** (`@mastra/core/agent-controller` · [agent-catalog-loader.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/agent-catalog-loader.ts)) | `loadAgentCatalog()`로 `md-meta` 동적 로드, `AgentController<CatalogControllerState>` · `PermissionPolicy` · `createMastraLocalDelegationBridge()` 구현 ([agent-catalog-runtime.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/agent-catalog-runtime.test.ts)) |
| **`Signals`** | **구현·검증 완료** (`@mastra/core/signals`) | `createSignal` 활용 (`createSignal({ type, contents, ... })`로 생성한 `signal`을 `session.sendSignal(signal, { requireDelivery: true })`에 전달해 `acp-v2-adapter` 메시지 삽입 장벽 구현; `createMessageSignal`은 미존재이므로 미사용) |
| **`Workspace` & `Skills`** | **구현·검증 완료** (`@mastra/core/workspace`) | `LocalFilesystem` (`readOnly: true, contained: true`), `MdMetaCatalogSkillSource`, `buildWorkspaceToolsConfigForPolicy`, `assertWorkspacePolicyNotEscalated` 강제 |
| **MCP 2026-07-28 게이트웨이 (`MastraAgentCatalogMcpServer`)** | **구현·검증 완료** (`@mastra/core/mcp` · [mastra-mcp-gateway.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-mcp-gateway.ts) · [mastra-mcp-cli.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/mastra-mcp-cli.ts)) | `MCPServerBase`(`mcpVersion: 2`, `protocolVersion: '2026-07-28'`) 기반 `startMastraMcpHttpServer`(`port: 0`, Streamable HTTP) · `startMastraMcpStdioServer` 및 독립 CLI(`pnpm run mcp:serve` / `pnpm run mcp:serve:http`) 구현(`startSSE` 미사용). `list_agents` · `get_agent` · `call_agent` · 추천 워크플로 노출 |
| **범용 DAG 위임 계약 (`agent-delegate`)** | **구현·검증 완료** (`@oa-sdk/authoring-kit` + [procedure-dag-compiler.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/procedure-dag-compiler.ts)) | `StageKind = 'agent-delegate'`, `AgentDelegationBridge`, `executeAgentDelegationTransport`, 커스텀 CLI/MCP/ACP/PM 브리지 및 `preSuspendByStage` 영속 복구 완료 |
| **외부 ACP Agent 위임 브리지 (`@mastra/acp@^0.4.5`)** | **구현·검증 완료** ([acp-client-bridge.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-client-bridge.ts) · [ops-acp-matrix.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/scripts/ops-acp-matrix.ts)) | `AcpAgent` · `createACPTool` 기반 `createAcpV2DelegationBridge`(`maxTimeoutRetries`/`retryBackoffMs` 선택적 재시도 복원력 포함) 및 `createCompositeAgentDelegationBridge` 구현. 내장 3모드 + 실제 `OpenCode@2.3.2`(`opencode acp`) · `gemini-cli@0.70.0`(`gemini --acp`) 매트릭스(`pnpm run ops:acp:matrix` 5/5 PASS) 및 [review-result.schema.json](../../examples/authoring-oa-sdk/agent-catalog/contracts/review-result.schema.json) 게이트 검증 ([acp-client-bridge.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/acp-client-bridge.test.ts)) |
| **범용 ACP v2 Server Adapter** | **구현·검증 완료** ([acp-v2-adapter/index.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-v2-adapter/index.ts) · [cli.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-v2-adapter/cli.ts)) | `protocol-handler.ts`, `session-mapper.ts`, `event-mapper.ts`, `entity-replay-manager.ts`, `permission-bridge.ts`, `cli.ts` 격리 구현. `sessionId`별 비차단 동시성, `@agentclientprotocol/sdk@0.21.1` 와이어 호환(`_meta` 미러링, `ToolKind` `'mcp' -> 'other'/'fetch'` 매핑) 및 4대 의미 불변식 검증 ([acp-v2-adapter.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/acp-v2-adapter.test.ts)) |
| **영속 Studio Storage & 재기동 안전 HITL** | **구현·검증 완료** (`@mastra/libsql@^1.34.0` + `node:sqlite` · [studio-storage.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/studio-storage.ts)) | Two-Store Locking(`LibSQLStore` `file:<path>` + `DatabaseSync` `<path>.studio.db`), 4종 런타임 영속화 및 재기동 후 `resumeProcedureDag` / `SpecVault` `main` 병합 검증 ([studio-persistence-hitl.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/studio-persistence-hitl.test.ts)) |

---

## 4. ACP v2 Adapter & 범용 위임의 4대 의미 불변식 (구현 및 테스트 검증 완료)

모든 불변식은 [acp-v2-adapter.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/acp-v2-adapter.test.ts), [acp-client-bridge.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/acp-client-bridge.test.ts), 및 풀스택 통합 E2E([fullstack-orchestration-e2e.test.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/tests/fullstack-orchestration-e2e.test.ts))에서 결정적으로 검증됩니다.

1. **입력 수락 ≠ 메시지 삽입 완료**:
   - [protocol-handler.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-v2-adapter/protocol-handler.ts)의 `session/prompt`는 ① `createSignal(...)` + `session.sendSignal(signal, { requireDelivery: true }).accepted` 확인, ② `session.subscribe`에서 `message_start`(`role: 'signal' | 'user'`) 관측 후 `messageInsertedAt` 기록, ③ `storage.getStore('memory')?.saveMessages(...)` 영속 저장의 **3단계 삽입 장벽**을 모두 통과한 뒤에만 완료합니다. `onBeforeMessageInsert` / `promptDispatchStage` 2단계 실패 테스트 심으로 삽입 전 중단 시 거부(reject)됨을 증명했습니다.
2. **취소 수신 ≠ 실행 종료 / Thread 복원 ≠ Run 복원**:
   - `session/cancel`은 즉시 `cancelRequestedAt`을 기록하고 비차단 `session.abortRun()`을 호출하되 `foregroundState`를 `'running'`으로 유지하며, `agent_end` 및 `session.abortSettled({ untilIdle: true })`가 완료된 이후에야 `terminatedAt`과 함께 `stopReason: 'cancelled'`, `foregroundState: 'idle'`로 `session/prompt`를 종료합니다.
   - [session-mapper.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-v2-adapter/session-mapper.ts)의 `session/resume`은 `resumeOnly: true`, `activeRunRestored: false`로 영속 `Thread`와 `storage.getStore('memory')`의 과거 메시지만 복원하며, 실행 중이던 Run을 거짓 복원하지 않습니다.
3. **ACP Capability 선언 ≠ 실제 보안 격리**:
   - `agent-profile`의 `workspacePolicy`(`read-only` / `isolated-write` / `workspace-write`)는 `CatalogAgentRuntime`, `AcpSessionMapper`, [permission-bridge.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-v2-adapter/permission-bridge.ts), [acp-client-bridge.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-client-bridge.ts) 전 계층에서 `assertWorkspacePolicyNotEscalated()`, `LocalFilesystem({ readOnly: true, contained: true })`, `assertSafeArtifactIsolationPath()`로 강제됩니다.
   - `read-only` 정책에서 변이 도구(`edit`/`delete`/`move`/`execute`/미허용 도구)는 클라이언트가 허용 응답을 보내더라도 자동 거절(`decline` / `cancelled`)되며, `agent-catalog/docs/*.md`의 SHA-256 해시는 세션 전후 100% 불변으로 유지됩니다.
4. **실행 종료 ≠ 검증 통과 (`completed !== passed`)**:
   - [transports.ts](../../packages/authoring-kit/src/transports.ts)의 `executeAgentDelegationTransport()`와 ACP v2 어댑터·클라이언트 브리지 양측 모두 `completed && validationPassed && (foregroundState === undefined || foregroundState === 'idle')` 3조건을 강제합니다.
   - 모델/에이전트 턴이 `end_turn`으로 정상 종료되었더라도 `review-result.schema.json` 스키마 위반(`[schema-compliance]`), `evidenceRefs` 누락(`[evidence-required]`), 또는 `read-only` 파일 쓰기 시도(`[workspace-policy]`, `touchedFiles.length > 0`)가 탐지되면 `validationPassed: false`, `passed: false`로 fail-closed 차단되며, HITL `resume(..., { approved: true })`를 호출해도 `finalResult.passed === false`로 승격되지 않습니다.

---

## 5. 범용 오케스트레이션 연결 패턴 (`ProcedureBlueprint` + `agent-delegate`)

도메인 고정 열거형 없이 어떤 CLI, MCP 서버, Mastra 로컬 에이전트, 외부 ACP v2 에이전트도 동일한 DAG 청사진에 조합할 수 있습니다.

- **커스텀 CLI / MCP 플러그인**: `CliStageSpec.binary`와 `McpStageSpec.server`는 임의 식별자 문자열을 허용하며, `ProcedureDagRuntime.startProcedureDag({ cliBinaryPaths, mcpServerPaths })`로 실행 번들을 주입합니다.
- **외부 ACP v2 위임 & 복합 브리지**: [acp-client-bridge.ts](../../examples/authoring-oa-sdk/spec-ops-agent-evals/src/acp-client-bridge.ts)의 `createAcpV2DelegationBridge({ catalog, defaultEndpoint, agentEndpoints })`로 `src/acp-v2-adapter/cli.ts` 또는 외부 ACP 에이전트(예: `claude`, `codex`, `opencode`, `gemini`)를 `@mastra/acp` `AcpAgent`로 연결하고, 혼합 스테이지 DAG에는 `createCompositeAgentDelegationBridge({ 'mastra-local': localBridge, 'acp-v2': acpBridge })`를 주입합니다.
- **전문 에이전트 위임 (`stageKind: "agent-delegate"`)**: [architecture-review.procedure.json](../../examples/authoring-oa-sdk/agent-catalog/blueprints/architecture-review.procedure.json)처럼 `agentId`, `protocol`(`mastra-local` | `acp-v2` | `mcp-agent`), `sessionMode`(`ephemeral` | `persistent`), `workspacePolicy`, `validationGates`, `approvalGate: "hitl"`을 선언하고 `startProcedureDag({ agentBridge })`로 실행합니다.
- **풀스택 통합 & 실증 검증**: `examples/authoring-oa-sdk/agent-catalog/` 워크스페이스는 단일 `.tsp` 컴파일(18종 산출물, 0 드리프트) · `meta check --strict`(0 에러 · 0 경고) · `meta graph --broken`(0 깨진 엣지) · `blueprint validate` · `guide check` · `pins verify`를 통과하며, `MastraAgentCatalogMcpServer` 발견 → ACP v2 `session/request_permission` + `review-result.schema.json` 게이트 → `SpecVault` `draft/<runId>` → Studio 재기동 HITL `resume` → `SpecVault` `main` 병합 전체 루프가 검증 완료되었습니다.
