# `@oa-sdk/authoring-kit/compiler` — 4단계 TypeSpec (`.tsp`) 스펙 컴파일러 아키텍처

[`@oa-sdk/authoring-kit/compiler`](../../packages/authoring-kit/src/compiler/index.ts)는 순수 데이터 모델 TypeSpec(`.tsp`) 단일 원천 파일(SSOT)을 파싱·정규화해 **Draft 2020-12 JSON Schema, TypeScript `.d.ts`, Zero-Eval 가드, `md-meta-schema-recipe/v1` + SHA-256 `registry.json`, `md-meta-domain-profile/v1`, 표준 IR(`authoring-tsp-ir/v1`), Mermaid 관계 그래프**로 컴파일하는 4단계 파이프라인입니다.

- 표준 라이브러리 가이드: [Authoring Kit 표준 가이드](./authoring-kit-standard.md)
- 패키지 진입점: [패키지 README](../../packages/authoring-kit/README.md) · [API Index](../internal/api-index.md#authoring-kit-oa-sdkauthoring-kit)
- 단일 파일 `.tsp` 실전 예제: [Character Bible SSOT](../../examples/authoring-oa-sdk/character-bible/tsp/character-bible.tsp) · [예제 README](../../examples/authoring-oa-sdk/character-bible/README.md)

---

## 1. 4단계 컴파일 파이프라인 (`Frontend -> IR -> Analyzer -> Emitters`)

```text
  [.tsp 단일 원천 + // @md.* Pragma]
                │
                ▼
  1. Frontend Parser (frontend.ts + pragma.ts)
     ├─ @oa-sdk/codegen/typespec (compileTypeSpecInMemory + compileTypeSpecToJsonSchemas)
     ├─ TypeSpec AST 오프셋(pos / id.pos) 기반 연속 // @md.* 라인 코멘트 파싱
     └─ BLAKE3(sourceSeals) 계산
                │
                ▼
  2. Normalizer -> Canonical IR (ir.ts, format: authoring-tsp-ir/v1)
     ├─ domain / aliases / models / recipes / proseSlots / relations / rootObserverRecipes
     └─ 결정적 irDigest (unkeyed BLAKE3 b3:...) 계산
                │
                ▼
  3. 9-Rule Semantic Analyzer (validator.ts, validateAuthoringSpecIr)
     ├─ Pragma 문법 오류 · 중복 레시피/산문 슬롯 · frontmatter 모델 누락
     ├─ role=identity 누락 · 미존재 section-ref 대상 · Axis A YAML/산문 섀도잉 차단
     └─ 정규식 검증 및 레시피 참조 순환(warning) 검사
                │
                ▼
  4. Pluggable Target Emitters (emitters.ts, TspEmitterRegistry)
     ├─ json-schema      -> *.schema.json (Draft 2020-12)
     ├─ types-dts        -> types.d.ts
     ├─ standalone-guards -> guards.js + guards.d.ts (Zero-eval)
     ├─ md-meta-recipes  -> *.recipe.json + SHA-256 registry.json
     ├─ domain-profile   -> config/profile.json (collectHeadingsBySchema 포함)
     ├─ ir-json          -> generated/spec.ir.json
     └─ mermaid-graph    -> generated/spec-graph.mmd
```

- **Zero TypeSpec Compiler Warning**: `// @md.*` Pragma는 일반 TypeSpec 주석이므로 `@typespec/compiler` 경고나 JSON Schema `description` 오염 없이 동작하며, AST `pos` / `id.pos` 바이트 오프셋에 결속되어 데코레이터(`@doc`, `@pattern`) 위·아래 어디에 두어도 정확히 매핑됩니다.
- **이중 봉인 무결성**: 모든 `md-meta` 레시피 파일은 `registry.json`에 SHA-256 + byte 길이로 봉인되며, 전체 컴파일 산출물은 섹션 6.4 unkeyed BLAKE3(`b3:`) 매니페스트 봉인으로 `oa-authoring tsp check`가 드리프트를 검출합니다.

---

## 2. `// @md.*` Pragma 문법 레퍼런스

| 계층 | 디렉티브 | 주요 키 / 인자 | 역할 |
| :--- | :--- | :--- | :--- |
| **파일 헤더** | `// @md.domain` | `id`, `name`, `version`, `owner`, `sourceLabel`, `canonicalArtifacts`, `defaultSchemaId`, `consumerProfile`, `updatedAt`, `tags`, `description`, `purpose` | 도메인 프로필(`profile.json`) 및 레지스트리 헤더 메타 선언 |
| **모델** | `// @md.recipe` | `id`, `name`, `version`, `frontmatter`, `graphRole=entity\|root-observer` | TypeSpec `model`을 `md-meta-schema-recipe/v1` 레시피로 승격 |
| **모델** | `// @md.purpose`, `@md.whenToUse`, `@md.canonicalId`, `@md.owner`, `@md.tags`, `@md.discriminators`, `@md.filePatterns`, `@md.guideline` | 자유 문자열 또는 쉼표 구분 목록 | 레시피 목적, 파일 패턴, AI/사람용 작성 지침 선언 |
| **모델 (Axis A)** | `// @md.prose` | `id`, `labels="한글\|English"`, `column`, `format=text\|lines\|bullets\|raw`, `required`, `writable`, `description` | `collectHeadingsBySchema`가 단독 소유할 산문 헤딩 슬롯 선언 |
| **모델** | `// @md.connectivity` | `identityUniqueness`, `sectionRefPolicy`, `resourcePathPolicy`, `proseLinkSync` | 레시피 미싱링크/참조 무결성 정책 선언 |
| **프로퍼티** | `// @md.field` | `column`, `role=identity\|section-ref\|resource-path\|status\|category\|metric\|alias\|base-path\|none`, `writable`, `required`, `refKind=section\|resource\|external`, `targetSchemas`, `allowAnchor`, `aggregation`, `aliases` | YAML 필드의 시맨틱 역할과 `section-ref` 대상 스키마 지정 |

---

## 3. 9대 의미 검증 진단 코드 (`CompilerDiagnosticCode`)

| 코드 | 심각도 | 검증 내용 |
| :--- | :--- | :--- |
| `TSP_IR_INVALID_PRAGMA_SYNTAX` | `error` | 닫히지 않은 문자열 따옴표, `key=value` 누락, 잘못된 `role`/`format`/`graphRole` |
| `TSP_IR_DUPLICATE_RECIPE_ID` | `error` | 동일 도메인 내 `@md.recipe id` 중복 선언 |
| `TSP_IR_DUPLICATE_PROSE_SLOT` | `error` | 단일 레시피 내 `@md.prose id` 중복 선언 |
| `TSP_IR_UNKNOWN_FRONTMATTER_MODEL` | `error` | `@md.recipe frontmatter=...`가 존재하지 않는 TypeSpec 모델명을 가리킴 |
| `TSP_IR_MISSING_IDENTITY_FIELD` | `error` | 레시피 섹션 모델에 `role=identity` 필드가 하나도 없음 |
| `TSP_IR_UNKNOWN_REF_TARGET_RECIPE` | `error` | `section-ref`의 `targetSchemas`가 선언되지 않은 레시피 ID를 참조함 |
| `TSP_IR_AXIS_A_PROSE_SHADOW` | `error` | `@md.prose id=X` 슬롯이 섹션 TypeSpec 모델의 YAML 프로퍼티 `X`와 충돌함 (Axis A 위반) |
| `TSP_IR_INVALID_PATTERN_REGEX` | `error` | TypeSpec `@pattern(...)` 정규표현식 컴파일 실패 |
| `TSP_IR_GRAPH_CYCLE_WARNING` | `warning` | 레시피 수준 `section-ref` 그래프에 순환 참조 존재 |

---

## 4. CLI 및 플러그형 커스텀 이미터

```bash
# 1. IR + Semantic Analyzer 사전 점검 (Mermaid 출력 지원, 오류 시 exit 1)
oa-authoring tsp inspect --entry examples/authoring-oa-sdk/character-bible/tsp/character-bible.tsp --json
oa-authoring tsp inspect --entry examples/authoring-oa-sdk/character-bible/tsp/character-bible.tsp --mermaid

# 2. 단일 .tsp 파일로 7대 타깃 일괄 컴파일 및 BLAKE3 드리프트 검사
oa-authoring tsp compile \
  --entry tsp/domain.tsp \
  --out-dir schemas \
  --emit-types generated/types.d.ts \
  --emit-guards generated/guards \
  --emit-profile config/profile.json \
  --emit-ir generated/spec.ir.json \
  --emit-mermaid generated/spec-graph.mmd

oa-authoring tsp check --entry tsp/domain.tsp --out-dir schemas \
  --emit-types generated/types.d.ts --emit-guards generated/guards \
  --emit-profile config/profile.json --emit-ir generated/spec.ir.json --emit-mermaid generated/spec-graph.mmd
```

프로그래밍 API에서는 `createDefaultTspEmitterRegistry().register({ id: 'custom-target', emit(ctx) { ... } })`로 사용자 정의 타깃 이미터를 추가한 뒤 `compileAuthoringSpecPipeline`에 전달할 수 있습니다.
