---
title: Evidence Flow 관계 그래프 작성 표준 가이드
type: engineering-spec
---

# Evidence Flow 관계 그래프 작성 표준 가이드

<!-- oa-authoring-guide:start -->

## 0. Evidence Flow 관계 그래프 작성 표준 가이드 (`evidence-flow-authoring-guide` v1.0.0)

> ef-node · ef-edge · ef-store-fsm · ef-evidence-binding 4종 레시피와 2계층(구조 참조 Layer A + 포트 배선 Layer B) 미싱링크 검증 규약을 정의하는 가이드.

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
6. **`ef-node` 2x2 포트 선언 및 Axis A 산문 헤딩 소유** (`EF_PORT_NAME_MISMATCH`) [error]:
   - `#### 역할 요약`(`roleSummary`)과 `#### 포트 계약`(`portNotes`)은 산문 헤딩이 소유하므로 `yaml meta schema=ef-node` 안에 직접 쓰지 마세요. 비-경계(`nodeKind !== boundary`) 노드의 입·출력 포트는 반드시 간선으로 연결해야 합니다.
7. **`ef-edge` `fromNode`/`toNode` 및 포트명 정합성** (`EF_UNWIRED_INPUT_PORT`) [error]:
   - `fromNode`는 출발 `ef-node`/`ef-store-fsm`의 실존 ID여야 하며 `fromPort`는 해당 노드의 `outPorts` 또는 `sideEffectPorts`에 속해야 합니다(`toNode`/`toPort` 동일).
8. **`ef-evidence-binding` `sourceArtifact` 본문↔YAML 링크 동기화** (`PROSE_LINK_UNDECLARED`) [error]:
   - Frontmatter 또는 section의 `sourceArtifact` 경로는 본문 마크다운 링크와 1:1 일치해야 하며(`--profile release-gate`), 대상 노드는 `targetNodes`, 간선은 `targetEdges`에 연결해야 합니다.

### 0-2. 복붙용 최소 템플릿 (Luna / 무추론(`none`) 모드 1-Shot 통과용)

경량 모델(`gpt-6-luna`, `reasoning_effort: none` 포함)이 추론 토큰 없이도 첫 시도에서 게이트를 통과하도록 아래 **정확한 골격**을 기준으로 작성하세요.

1. **`docs/flows/*-nodes.md` — 신규 노드 최소 골격** · Luna Ready
   - `roleSummary`와 `portNotes`는 반드시 아래 산문 헤딩(`#### 역할 요약`, `#### 포트 계약`)으로 작성하세요.
   ````markdown
   ### EFN-EXAMPLE — Example Node
   
   ```yaml meta schema=ef-node
   id: EFN-EXAMPLE
   dslName: example_node
   nodeKind: pure
   status: active
   inPorts:
     - input_signal
   outPorts:
     - output_result
   ```
   
   #### 역할 요약
   
   입력 신호를 정규화해 결과 포트로 전달합니다.
   
   #### 포트 계약
   
   `input_signal` 수신 후 불변 구조체로 `output_result`를 방출합니다.
   ````
2. **`docs/flows/*-edges.md` — 신규 간선 최소 골격** · Luna Ready
   - `fromNode`와 `toNode`는 `candidateTargets`에 존재하는 실존 노드 ID만 선택하고, `#### 전이 근거`를 작성하세요.
   ````markdown
   ### EFE-SRC-TO-DST — Source to Dest Edge
   
   ```yaml meta schema=ef-edge
   id: EFE-SRC-TO-DST
   edgeKind: dataflow
   fromNode: EFN-START
   fromPort: output_result
   toNode: EFN-EXAMPLE
   toPort: input_signal
   transformOp: identity
   status: active
   ```
   
   #### 전이 근거
   
   입구 경계에서 생성된 정규화 페이로드를 다음 노드로 안전하게 전달합니다.
   ````

### 0-3. 게이트 실패 코드별 즉시 복구 표

| 실패 코드 | 원인 | 즉시 수정 조치 |
| :--- | :--- | :--- |
| `TSP_SCHEMA_DRIFT` | `.tsp` SSOT 변경 후 `oa-authoring tsp compile`를 재실행하지 않았거나 산출물 JSON Schema가 수동 편집됨 | `oa-authoring tsp compile`로 스키마·타입·가드·레시피를 재생성하고 `oa-authoring tsp check`로 BLAKE3 드리프트 0건을 확인하세요. |
| `HEADING_TARGET_SHADOWS_YAML` | `yaml meta` 블록 안에 `collectHeadings` `to:` 소유 필드를 중복 선언함 | YAML 블록에서 해당 키를 삭제하고 선언된 `#### <헤딩>` 본문만 유지하세요. |
| `DANGLING_SECTION_REF` | 존재하지 않는 엔티티 ID 또는 허용 스키마(`targetSchemas`) 외 ID를 참조함 | `OpenSlotScanner`의 `candidateTargets`에 포함된 실존 ID로 교정하세요. |
| `MISSING_RESOURCE_PATH` | 지정한 `resource-path` 파일이 존재하지 않거나 상대 경로가 잘못됨 | 대상 문서 위치 기준 실제 존재하는 파일의 상대 경로로 수정하세요. |
| `CONF_NAMESPACE_COLLISION` | PM 계약(`pm-*`, `CONF-ART-*`)과 회의 원장(`meeting-*`, `CONF-01`)을 동일 워크스페이스에 혼용함 | 두 도메인 레시피를 별도 물리 워크스페이스·청사진으로 분리하세요. |
| `EF_PORT_NAME_MISMATCH` | `ef-edge`의 `fromPort`/`toPort`가 연결 노드의 선언 포트 배열에 존재하지 않음 | 대상 노드의 `outPorts`/`sideEffectPorts` 또는 `inPorts`/`sideInPorts` 목록과 포트명을 정확히 일치시키세요. |
| `EF_UNWIRED_INPUT_PORT` | 비-경계(`nodeKind !== boundary`) 노드의 입력 포트에 연결된 `ef-edge`가 0건임 | 해당 `toNode` 및 `toPort`를 가리키는 `ef-edge`를 추가하거나 노드의 `inPorts`를 정리하세요. |
| `EF_DEAD_END_OUTPUT_PORT` | 비-경계 노드의 출력/부수효과 포트에서 나가는 `ef-edge`가 0건임 | 후속 노드 또는 경계 노드(`boundary`)로 향하는 `ef-edge`를 추가하세요. |
| `PROSE_LINK_UNDECLARED` | YAML `sourceArtifact`/`sourceDsl` 경로가 본문 마크다운 링크와 불일치함 | `yaml meta`의 `sourceArtifact` 경로와 본문 마크다운 상대 경로 링크를 동일하게 맞추세요. |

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
