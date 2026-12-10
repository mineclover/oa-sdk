---
title: Project Documentation Guide
type: engineering-spec
---

# [[DocumentationGuide]]

> 아래 `oa-authoring-guide` 마커 구간은 `config/authoring-guide.json` 기준으로 `oa-authoring guide sync`가 동기화하며, `ttsc-doc:guidebook` 마커 구간은 `.ttsc-doc.json` 기준으로 `ttsc-doc sync`가 자동 동기화합니다.

<!-- oa-authoring-guide:start -->

## 0. Spec-Ops 도메인 작성 표준 가이드 (`spec-ops-authoring-guide` v1.0.0)

> ttsc-doc 3계층 SSOT(design/specs/engineering/reference)와 interface-spec 레시피·Axis A 단일 소유권을 결합한 Spec-Ops 작성 규약 정본.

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
6. **`[[Checkpoint]]` 링크 백틱 금지 (허브 도달성 보장)** (`UNUSED_DOC`) [error]:
   - 신규 문서 작성 후 `docs/README.md`의 `## Backlinks` 앞쪽에 상대 마크다운 링크와 함께 백틱 없이 `[[Checkpoint]]`를 기입하세요(`doc audit --strict` 통과 필수).
   ```markdown
   - [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]
   ```
   - 금지 예: `` - Interface Management Overview — `[[InterfaceManagementOverview]]` ``
7. **`interface-spec` 섹션 필수 필드 및 Enum 규칙** (`RECIPE_FIELD_REQUIRED`) [error]:
   - 필수 키는 `id` (`^IF-\d{3,}$`), `status` (`draft|review|active|deprecated`), `protocol` (`http-rest|in-process-fetch|mock-fetch|hybrid`), `transportPolicy` (`swappable|zero-socket-capable|http-only`), `errorContract`, `slaMs` (`1..60000`), `designRationale`, `operationId`입니다.
8. **Frontmatter `sectionDefaults` 스칼라 상속 규칙** [warning]:
   - 문서 Frontmatter `sectionDefaults:`에 스칼라 기본값(`status`, `protocol`, `transportPolicy`)이 선언되어 있으면 하위 섹션 YAML에서 중복 선언을 생략하고 예외만 덮어쓰세요(배열/리스트는 하위 헤딩에 작성).
9. **Axis A 단일 소유권 (`#### 검증 시나리오` → `scenarios`)** (`HEADING_TARGET_SHADOWS_YAML`) [error]:
   - `scenarios` 필드는 Layer 1.5 `#### 검증 시나리오` 불릿 목록이 소유하므로 ```` ```yaml meta schema=interface-spec ```` 안에 `scenarios:` 키를 직접 적지 마세요.
10. **레이어 위생 및 `## Backlinks` 경계 준수** (`TTSC-DOC-LAYER-HYGIENE`) [error]:
   - `docs/design/`·`docs/specs/` 본문에는 `.tsx`·`vite.config`·`CREATE TABLE` 등 구현 세부를 적지 마세요. 기존 문서에 섹션을 추가할 때는 반드시 하단 `---` + `## Backlinks` 위쪽에 삽입하세요.

### 0-2. 복붙용 최소 템플릿 (Luna / 무추론(`none`) 모드 1-Shot 통과용)

경량 모델(`gpt-6-luna`, `reasoning_effort: none` 포함)이 추론 토큰 없이도 첫 시도에서 게이트를 통과하도록 아래 **정확한 골격**을 기준으로 작성하세요.

1. **`docs/specs/*.md` — 신규 인터페이스 섹션 최소 골격** · Luna Ready
   - 하단 `## Backlinks` 위쪽에 삽입하며 YAML 펜스 내부에 `scenarios:`를 직접 적지 않습니다.
   ````markdown
   ### IF-XXX — 인터페이스 이름
   
   ```yaml meta schema=interface-spec
   id: IF-XXX
   operationId: exampleOperationId
   status: active
   protocol: hybrid
   transportPolicy: swappable
   errorContract: ApiEnvelope<500>
   designRationale: 한 문장 설계 의도.
   slaMs: 500
   ```
   
   #### 검증 시나리오
   
   - happy-path
   
   #### 검증 메모
   
   핵심 검증 포인트를 1문장으로 적습니다.
   ````
2. **`docs/design/*.md` — 신규 설계 문서 + 허브 연결 골격** · Luna Ready
   - 구현 파일명(`.tsx` 등) 기재를 금지하고, `docs/README.md`의 `## Backlinks` 앞 `1. Design`에 백틱 없는 위키링크를 추가하세요.
   ```markdown
   ---
   title: Document Title
   ---
   
   # [[DocumentCheckpoint]]
   
   핵심 개념과 경계를 아키텍처 관점에서 서술합니다.
   
   - 관련 문서: [[InterfaceManagementOverview]] · [[AuthoringInterfaceSpec]] · [[ProtocolTransportSpec]]
   ```

### 0-3. 게이트 실패 코드별 즉시 복구 표

| 실패 코드 | 원인 | 즉시 수정 조치 |
| :--- | :--- | :--- |
| `TSP_SCHEMA_DRIFT` | `.tsp` SSOT 변경 후 `oa-authoring tsp compile`를 재실행하지 않았거나 산출물 JSON Schema가 수동 편집됨 | `oa-authoring tsp compile`로 스키마·타입·가드·레시피를 재생성하고 `oa-authoring tsp check`로 BLAKE3 드리프트 0건을 확인하세요. |
| `HEADING_TARGET_SHADOWS_YAML` | `yaml meta` 블록 안에 `scenarios:` 키를 중복 선언함 | `yaml meta`에서 `scenarios:` 삭제 후 `#### 검증 시나리오` 불릿만 유지 |
| `DANGLING_SECTION_REF` | 존재하지 않는 엔티티 ID 또는 허용 스키마(`targetSchemas`) 외 ID를 참조함 | `OpenSlotScanner`의 `candidateTargets`에 포함된 실존 ID로 교정하세요. |
| `MISSING_RESOURCE_PATH` | 지정한 `resource-path` 파일이 존재하지 않거나 상대 경로가 잘못됨 | 대상 문서 위치 기준 실제 존재하는 파일의 상대 경로로 수정하세요. |
| `CONF_NAMESPACE_COLLISION` | PM 계약(`pm-*`, `CONF-ART-*`)과 회의 원장(`meeting-*`, `CONF-01`)을 동일 워크스페이스에 혼용함 | 두 도메인 레시피를 별도 물리 워크스페이스·청사진으로 분리하세요. |
| `UNUSED_DOC` | 신규 문서를 허브에 연결하지 않았거나 위키링크를 백틱으로 감쌈 | `docs/README.md`의 `## Backlinks` 위쪽에 백틱 없이 `[[Checkpoint]]` + 상대 링크 추가 |
| `UNREACHABLE_DOC` | 허브(`docs/README.md`)로부터 도달 가능한 인입 경로 부재 | `docs/README.md` 목차 허브에서 대상 문서로 백틱 없는 `[[Checkpoint]]` 링크 연결 |
| `TTSC-DOC-LAYER-HYGIENE` | `design/`·`specs/` 본문에 `.tsx`, `vite.config`, `CREATE TABLE`, `docker compose`, `wrangler` 포함 | 구현 파일·명령어 언급을 `docs/engineering/`으로 이동하거나 개념 용어로 치환 |
| `TTSC-DOC-SECTION-META-REQUIRED` | `docs/specs/` 섹션 헤딩 아래 첫 블록에 `yaml meta` 누락 | 헤딩 직후에 ```` ```yaml meta schema=interface-spec ```` 추가 |
| `RECIPE_FIELD_REQUIRED` | `id`, `errorContract`, `slaMs` 또는 `sectionDefaults` 기반 필수 값 누락 | 누락 키 채우기 (`status: active`, `protocol`, `transportPolicy`, `slaMs` 확인) |
| `BROKEN_WIKILINK` | 존재하지 않는 `[[Target]]` 또는 잘못된 상대 경로 | 실제 존재하는 H1 `# [[Checkpoint]]`, `#IF-00X`, 상대 파일 경로로 교정 |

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

<!-- ttsc-doc:guidebook:start -->

## 1. 활성 문서 아키텍처 및 레이어 규약 (`.ttsc-doc.json` SSOT)

- **활성 `docProfile`**: `design+specs+engineering+reference`
- **활성 코드/의도 프리셋**: `builtin:default`
- **공유 마커 프로필 (`shared-marker-profile/v1`)**: `interface-spec@1.0.0`
- **가이드북 동기화 대상**: `docs/DOCUMENTATION-GUIDE.md` (`ttsc-doc sync` 자동 갱신 / `sync --check` 드리프트 검증)

```text
docs/
├─ README.md / 가이드북      ← [Layer 0] 목차 허브 · 문서 규약 정본
├─ design/            ← [intent] Narrative Intent & Design
├─ specs/             ← [structured-spec] Structured Specifications
├─ engineering/       ← [implementation] Engineering & Operations
└─ reference/         ← [archive] Reference Archive
```

| 레이어 ID | 경로 | 역할 (`role`) | 소유하는 정보 (SSOT) | 자동 검증 · 제외 규칙 |
| :--- | :--- | :--- | :--- | :--- |
| **`design`** | `docs/design/` | `intent` | 기획 목적, 도메인 원칙, UX 의도와 경량 REQ-* 요구사항 소유 | 구현 세부 금지 패턴 5개(`TTSC-DOC-LAYER-HYGIENE`) |
| **`specs`** | `docs/specs/` | `structured-spec` | 헤딩 직후 yaml meta 기반 정형 계약·불변 ID·코드 바인딩 소유 | 구현 세부 금지 패턴 5개(`TTSC-DOC-LAYER-HYGIENE`), `yaml meta` 필수(`TTSC-DOC-SECTION-META-REQUIRED`) |
| **`engineering`** | `docs/engineering/` | `implementation` | 시스템 모듈 구조, API 계약, 런타임·DB·배포 및 검증 절차 기록 | 별도 제한 없음 |
| **`reference`** | `docs/reference/` | `archive` | 과거 계약, 마일스톤 기록, 은퇴한 명세의 참조 보관 | `unusedDocuments` 제외 |

### 레이어 분류 기준 (어디에 작성하는가)

- **design (`docs/design/`)**: 원칙·사용자 흐름·협업 경계를 서술형으로 설명할 때
- **specs (`docs/specs/`)**: 반복 스키마(schema=...)·상태/속성 집계·코드 바인딩이 필요할 때
- **engineering (`docs/engineering/`)**: 구현 아키텍처, 파일/모듈 매핑, 빌드·운영 절차를 다룰 때
- **reference (`docs/reference/`)**: 활성 개발에서 은퇴했으나 이력 보존이 필요한 문서 보관 시

## 2. 단일 문서 4단 골격 및 `yaml meta` 규약

1. **YAML Frontmatter + `# [[Checkpoint]]`**: 모든 관리 문서는 H1에 고유 논리 주소(예: `# [[Checkpoint]]`)를 선언합니다.
2. **헤딩 직후 `yaml meta` 블록 (활성)**: ATX 헤딩 바로 아래 ```` ```yaml meta ```` 블록의 `id`, `ttscReqId`, `status`, `tags`, 관계 10종(`dependsOn`/`refines`/`related`/`supersedes`/`operationalizes`/`constrains`/`verifiedBy`/`exemplifies`/`conflictsWith`/`mirrors`), `bindings`가 `SpecGraph`로 자동 투영됩니다.
   - `yaml meta` 필수 레이어(허브 `README.md`/`index.md` 제외): `specs/`
   - 산문 구현 세부 금지 레이어: `design/`, `specs/` (`yaml meta` / `tsdoc-spec` 펜스 내 `bindings:` 코드 ID는 자동 예외)
3. **자유 Prose 본문**: 펜스 바깥에 사람이 읽는 배경과 의도를 서술합니다.
4. **하단 `## Backlinks` (자동 생성)**: `ttsc-doc sync`가 관리합니다. **본문과 신규 `[[Link]]` 참조는 반드시 `## Backlinks` 앞에 추가**하세요(실수로 `## Backlinks` 뒤에 덧붙인 사용자 본문은 `ttsc-doc sync`가 `## Backlinks` 위로 자동 승격 보존함).

## 3. 코드 TSDoc 연계 및 제약 전파 규칙

- **파일 책임 태그 (`wc`)**: `@responsibility`, `@fileoverview`, `@functionality`, `@context`
- **심볼 배지 태그 (`wc`)**: `@feature`, `@layer`, `@implements`, `@protocol`, `@operationId`, `@scenarios`
- **테스트 탐색 경로 (`wc`)**: `src/__tests__`, `__tests__`, `../../../test/integration`
- **상위 제약 전파 카테고리 (`dc` InheritedNotes)**: **Contract** (`@contract`, `@precondition`, `@postcondition`) · **Error/Throws** (`@errorPattern`, `@throws`) · **Side Effect** (`@sideEffect`) · **Invariant** (`@invariant`, `@invariants`, `@immutable`, `@boundary`, `@layer`, `@implements`) · **Protocol & SLA Constraints** (`@transportPolicy`, `@errorContract`)
- **로컬 격리 카테고리 (`dc` 로컬 전용)**: **Problem** (`@problem`) · **Solves** (`@solves`) · **Decision** (`@decision`) · **Rationale** (`@rationale`) · **Consequences** (`@consequences`) · **Evidence** (`@evidence`, `@evidenceReview`) · **Evidence Exclude** (`@evidenceExclude`) · **Interface Design Rationale** (`@designRationale`)
- **합성 의미 간선 (`trace` / `impact`)**: `@enhances` → `enhances` (전파=true), `@implementsInterface` → `implements-interface` (전파=true), `@relatedTo` → `related_to` (전파=false), `@requires` → `requires` (전파=true), `@swapsTransport` → `swaps-transport` (전파=true)

### 마크다운 YAML ↔ 코드 TSDoc 호환 키 (자동 투영)

문서 `frontmatter` 또는 헤딩 직후 `yaml meta`에 아래 Grade 1 키(스칼라 또는 YAML 리스트)를 적으면 코드 주석 없이도 `wc` / `dc` (`DocDesignNotes`)에 동일 카테고리로 자동 투영됩니다.

| 호환 등급 | 대상 어휘 | 동작 · 경계 |
| :--- | :--- | :--- |
| **Grade 1 · 책임 (`wc`)** | `responsibility`, `fileoverview`, `functionality`, `context` | `documentOnly` `wc` 직접 노출 + 코드 `@responsibility` 미기재 시 폴백 |
| **Grade 1 · 배지 (`wc`)** | `feature`, `layer`, `implements`, `protocol`, `operationId`, `scenarios` | `DocumentTags`로 추출되어 `wc`에 노출 |
| **Grade 1 · 전파 제약 (`dc`, 2-hop+)** | `contract`, `precondition`, `postcondition`, `errorPattern`, `sideEffect`, `invariant`, `invariants`, `immutable`, `boundary`, `layer`, `implements`, `transportPolicy`, `errorContract` *(복수형 `contracts`/`invariants` 등 지원)* | 연결 심볼 `dc` + 호출자 `InheritedNotes`까지 전파 |
| **Grade 1 · 로컬 기록 (`dc`, 전파 금지)** | `problem`, `solves`, `decision`, `rationale`, `consequences`, `evidence`, `evidenceReview`, `evidenceExclude`, `designRationale` *(복수형 `decisions`/`evidenceRefs` 지원)* | 문서·직접 연결 심볼 `dc`에만 노출(2-hop 전파 차단) |
| **Grade 2 · SpecGraph 10종 관계** | `dependsOn (alias: requires)`, `refines (alias: enhances)`, `related (alias: relatedTo)`, `supersedes (alias: replaces)`, `operationalizes (alias: governedBy)`, `constrains (alias: forbids)`, `verifiedBy (alias: validates)`, `exemplifies (alias: explains)`, `conflictsWith (alias: excludes)`, `mirrors (alias: syncedFrom)` | 요구사항·문서 간 10종 방향/대칭/검증·미러 간선 생성 |
| **Grade 3 · 코드 전용 (비호환)** | `@param / @returns / @throws`, `@implementationTradeoff`, `@enhances`, `@implementsInterface`, `@relatedTo`, `@requires`, `@swapsTransport` | YAML에 적혀도 코드 제약/간선으로 승격하지 않음 (코드→문서 결속은 `bindings:` 사용) |

> Layer 2 엄격 레시피(`md-meta-core`) 문서에서는 레시피에 이미 포함된 도메인 필드가 위 프리셋 키와 1:1 매칭되어 추가 키 없이 자동 투영됩니다.

## 4. 양방향 읽기 및 반복 운영 명령어

```bash
# 문서 생성 · 은퇴 · 건강도 감사 (Doc Authoring)
ttsc-doc doc new <layer> <slug> --link-hub
ttsc-doc doc archive '[[Checkpoint]]' --unlink-hub
ttsc-doc doc audit --strict

# 문서 출발 읽기 (Doc-First)
ttsc-doc route doc-map
ttsc-doc route section-meta --layer specs
ttsc-doc wc '[[Checkpoint]]'
ttsc-doc dc SectionID
ttsc-doc trace <REQ-A> <REQ-B>

# 코드 출발 읽기 (Code-Anchored)
ttsc-doc wc src/index.ts --llm
ttsc-doc dc src/index.ts
ttsc-doc route impact src/index.ts

# 동기화 및 품질 게이트
ttsc-doc route guidebook
ttsc-doc sync
ttsc-doc sync --check
ttsc-doc route graph-lint
```

## 5. 활성 품질 게이트 및 진단 복구표

| 검사 / 진단 코드 | 발동 조건 | 복구 조치 |
| :--- | :--- | :--- |
| `TTSC-DOC-LAYER-HYGIENE` | `design/`, `specs/` 본문에 금지 패턴(구현 세부) 포함 | 구현 파일·DB 세부를 구현 레이어로 이동 (단, `yaml meta` `bindings:`는 허용) |
| `TTSC-DOC-SECTION-META-REQUIRED` | `specs/` 문서에 헤딩 직후 `yaml meta` 누락 | ATX 헤딩 아래 ```` ```yaml meta ```` 블록 추가 또는 `requireSectionMeta: false` 지정 |
| `TTSC-DOC-GUIDEBOOK-DRIFT` | `.ttsc-doc.json` 변경 후 가이드북 미동기화 | `ttsc-doc sync` 실행해 마커 구간 자동 갱신 |
| `TTSC-DOC-DUPLICATE-CHECKPOINT` | 둘 이상의 활성 문서가 동일 H1 `[[Checkpoint]]` 정의 | 중복 이름을 고유 체크포인트로 바꾸거나 퇴역 문서를 `doc archive`로 이관 |
| SpecGraph 순환 오류 | 계층 DAG(`dependsOn`·`refines`·`operationalizes`·`constrains`·`exemplifies`) 또는 `supersedes` DAG에 순환 존재 | `doc audit`이 보고한 순환 경로에서 역방향 의존성을 제거하거나 비방향 `related`로 변경 |
| `brokenLinks` | 미존재 `[[Target]]` 또는 미존재 `[[Checkpoint#Section]]` 앵커 참조 | 대상 체크포인트·섹션 헤딩/`yaml meta` `id` 생성 또는 링크 교정 |
| `unusedDocuments` / `unreachableDocs` | 비아카이브 문서에 유입 링크·코드 없음 또는 허브 미도달 고립 섬(`A ↔ B`) | 허브(`README.md`/`index.md`)에서 `## Backlinks` 앞에 링크하거나 `doc archive`로 이관 (`doc audit --strict` 검증) |
| `TTSC-DOC-TAG-TARGET` | `@requires` 등 관계 태그 대상 심볼 미해석 | 심볼명 또는 정본 ID(`file.ts#Symbol:kind`)로 수정 |

<!-- ttsc-doc:guidebook:end -->

---

## Backlinks

### Referenced By

- [[SpecOpsHub]] → docs/README.md:17

