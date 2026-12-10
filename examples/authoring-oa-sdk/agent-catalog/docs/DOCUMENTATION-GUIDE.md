---
title: Mastra + ACP v2 + MCP 전문 에이전트 카탈로그 작성 표준 가이드
type: engineering-spec
---

# Mastra + ACP v2 + MCP 전문 에이전트 카탈로그 작성 표준 가이드

<!-- oa-authoring-guide:start -->

## 0. Mastra + ACP v2 + MCP 전문 에이전트 카탈로그 작성 표준 가이드 (`agent-catalog-authoring-guide` v1.0.0)

> 단일 TypeSpec(.tsp) SSOT에서 파생된 skill-spec · workflow-contract · agent-profile · service-exposure 4종 레시피와 section-ref/resource-path/Axis A 작성 규약.

### 0-1. 도메인 작성 핵심 규칙 (실전 체크리스트)

1. **Axis A 단일 작성자 소유권 (`collectHeadings` `to:` 보호)** (`HEADING_TARGET_SHADOWS_YAML`) [error]:
   - `profile.json`의 `collectHeadingsBySchema`에서 `to:`로 지정된 필드는 해당 산문 헤딩(`#### <라벨>`)이 단독 소유하므로 ```` ```yaml meta ```` 블록 안에 동일 키를 직접 작성하지 마세요.
2. **참조(`section-ref` / `resource-path`) 실존성 검증** (`DANGLING_SECTION_REF`) [error]:
   - 모든 `section-ref` 필드는 `candidateTargets` 또는 동일 배치 내 실존 ID만 참조해야 하며, `resource-path`는 실제 파일 상대 경로와 대소문자까지 일치해야 합니다.
3. **자리표시자(Placeholder) 및 불완전 스텁 금지** (`OPEN_SLOT_PLACEHOLDER`) [error]:
   - `TBD`, `<TBD>`, `TODO`, `FIXME`, `미정`, `작성 예정`을 YAML 필드나 필수 헤딩 본문에 남기지 마세요.
4. **TypeSpec (`.tsp`) SSOT 스키마 작성 및 드리프트 0건 검증** (`TSP_SCHEMA_DRIFT`) [error]:
   - 도메인 스키마와 계약은 JSON Schema를 수작업으로 작성하지 않고 `.tsp` 모델로 선언한 뒤 `oa-authoring tsp compile`로 Draft 2020-12 JSON Schema·타입·가드·레시피를 결정적 생성하고 `oa-authoring tsp check`로 드리프트 0건을 유지하세요.
5. **OpenAI Responses API(`/v1/responses`) 및 4대 트랜스포트 격리** (`CONF_NAMESPACE_COLLISION`) [error]:
   - OpenAI 호출은 `/v1/responses`만 사용하며(`provider.chat(` 금지), 외부 CLI/MCP/PM/HITL 실행은 `CONF-` 네임스페이스 분리와 Zero Root Pollution(`artifacts/runs/<runId>/`)을 준수합니다.
6. **정적 선언(md-meta)과 동적 실행 상태(ACP v2/AgentController) 분리** (`ARCHITECTURE_BOUNDARY`) [error]:
   - md-meta에는 Agent/Skill/Workflow/Exposure 선언·정책·계약만 작성하고, 실시간 ACP 세션 상태(idle/running/requires_action), messageId upsert, toolCallId, Thread 이력은 저장하지 마세요.
7. **Skill/Workflow/Subagent section-ref 및 Schema/Blueprint resource-path 실존성** (`DANGLING_SECTION_REF`) [error]:
   - agent-profile의 skills(SKILL-*), workflows(WF-*), subagents(AGENT-*)와 service-exposure의 targetAgent/targetWorkflows는 반드시 실존 ID를 참조해야 하며, inputSchemaPath/outputSchemaPath/blueprintPath는 실제 파일 경로여야 합니다.
8. **Axis A 산문 헤딩 단일 소유 (YAML 중복 금지)** (`AXIS_A_OWNERSHIP`) [error]:
   - #### 역할 및 판단 기준(instructionsProse), #### 금지 경계 및 승인 정책(policyNotes), #### 수행 방법(methodProse), #### 검증 기준(verificationProse), #### 절차 요약(procedureSummary), #### 노출 및 매핑 규약(exposureNotes)은 산문 헤딩에만 작성하고 YAML 블록에 중복 선언하지 마세요.

### 0-3. 게이트 실패 코드별 즉시 복구 표

| 실패 코드 | 원인 | 즉시 수정 조치 |
| :--- | :--- | :--- |
| `TSP_SCHEMA_DRIFT` | `.tsp` SSOT 변경 후 `oa-authoring tsp compile`를 재실행하지 않았거나 산출물 JSON Schema가 수동 편집됨 | `oa-authoring tsp compile`로 스키마·타입·가드·레시피를 재생성하고 `oa-authoring tsp check`로 BLAKE3 드리프트 0건을 확인하세요. |
| `HEADING_TARGET_SHADOWS_YAML` | `yaml meta` 블록 안에 `collectHeadings` `to:` 소유 필드를 중복 선언함 | YAML 블록에서 해당 키를 삭제하고 선언된 `#### <헤딩>` 본문만 유지하세요. |
| `DANGLING_SECTION_REF` | 존재하지 않는 엔티티 ID 또는 허용 스키마(`targetSchemas`) 외 ID를 참조함 | `OpenSlotScanner`의 `candidateTargets`에 포함된 실존 ID로 교정하세요. |
| `MISSING_RESOURCE_PATH` | 지정한 `resource-path` 파일이 존재하지 않거나 상대 경로가 잘못됨 | 대상 문서 위치 기준 실제 존재하는 파일의 상대 경로로 수정하세요. |
| `CONF_NAMESPACE_COLLISION` | PM 계약(`pm-*`, `CONF-ART-*`)과 회의 원장(`meeting-*`, `CONF-01`)을 동일 워크스페이스에 혼용함 | 두 도메인 레시피를 별도 물리 워크스페이스·청사진으로 분리하세요. |

### 0-4. 단계·중요도별 3티어 모델 라우팅 & `reasoning_effort` 정책

> `gpt-6-luna`·`gpt-6.1-terra`는 `none|low|medium|high`를 지원하며, `gpt-6.2-sol`은 최소 `low`부터 지원합니다(`none` 거부).

| 작업 단계 (`stage`) | 중요도 | 1차 모델 (`effort`) | 에스컬레이션 사다리 | 선정 근거 |
| :--- | :--- | :--- | :--- | :--- |
| 일상 스펙 섹션 추가·수정 (`routine-spec-edit`) | `low` / `standard` | **`gpt-6-luna` (`none`)** | gpt-6.1-terra (medium) → gpt-6.2-sol (medium) | 1-shot 100%, 평균 9.8초·추론 토큰 `0` 최저 지연 |
| 신규 문서 + 허브 연결 (`new-doc-and-hub`) | `low` / `standard` | **`gpt-6.1-terra` (`low`)** | gpt-6.2-sol (medium) | 평균 16.3초(Terra 중 최속), 다중 파일 안정성 |
| 설계 문서 (`architecture-design`) | `low` / `standard` | **`gpt-6.1-terra` (`low`)** | gpt-6.2-sol (medium) | 소량 추론으로 설계 일관성·속도 균형 |
| 고중요 설계/신규 문서 | `high` | **`gpt-6.2-sol` (`medium`)** | (단독 고품질 실행) | 규격 모호성·복잡 설계에서 최고 1-shot 정밀도 (`sol`은 `none` 미지원) |
| 계약/스키마 거버넌스·핵심 릴리스 (`contract-governance` / `critical-release`) | `standard`~`critical` | **`gpt-6.2-sol` (`medium`)** | (단독 고품질 실행) | TypeSpec/마커/도메인 프로필 파괴적 변경 방지 |

### 0-5. 실행 트랜스포트 · 무결성 해시(`hash-spec/v1`) 표준 경계

- **OpenAI API 엔드포인트**: `/v1/responses` (레거시 `/v1/chat/completions` 금지)
- **허용 실행 트랜스포트 (`stageKind`)**: `slot-fill`, `pm-dispatch-eval`, `cli-json-step`, `mcp-agent-step`, `md-hitl-ledger`
- **네임스페이스 격리**: PM 계약(CONF-ART-*)과 회의 원장(CONF-01)은 단일 물리 워크스페이스/청사진에서 혼용하지 않습니다.
- **격리 쓰기 가드**: 생성 산출물 및 회의 원장은 격리 임시 디렉터리 또는 artifacts/runs/<runId>/ 하위만 허용합니다.
- **섹션 6.4 해시 계약 (`hash-spec/v1`)**: 개별 섹션 `sections[].hash` = **RapidHash V3 (seed=0, 64-bit, rh3:)**, 논리 원문 `doc_seal` = **BLAKE3 (unkeyed, 256-bit, b3:)**, 업스트림 핀 = **SHA-256 (manifest) + BLAKE3 (transferSeal)**

<!-- oa-authoring-guide:end -->
