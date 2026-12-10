# Character Bible (`md-meta` + 단일 TypeSpec `.tsp` SSOT 신규 도메인)

`@oa-sdk/authoring-kit/compiler`의 **4단계 `.tsp` 컴파일러 & `// @md.*` Pragma 문법**으로 **단일 `.tsp` 파일**에서 모든 계약을 파생·검증하는 도메인 워크스페이스입니다.

- 단일 도메인 TypeSpec SSOT (`// @md.*` Pragma 내장): [tsp/character-bible.tsp](./tsp/character-bible.tsp)
- `.tsp` 컴파일 JSON Schema · 레시피 · 레지스트리: [schemas/CharacterProfile.schema.json](./schemas/CharacterProfile.schema.json) · [schemas/CharacterRelationship.schema.json](./schemas/CharacterRelationship.schema.json) · [schemas/char-profile.recipe.json](./schemas/char-profile.recipe.json) · [schemas/char-relation.recipe.json](./schemas/char-relation.recipe.json) · [schemas/registry.json](./schemas/registry.json)
- `.tsp` 컴파일 IR · 그래프 · 타입 · Zero-Eval 가드: [generated/spec.ir.json](./generated/spec.ir.json) · [generated/spec-graph.mmd](./generated/spec-graph.mmd) · [generated/types.d.ts](./generated/types.d.ts) · [generated/guards/guards.js](./generated/guards/guards.js)
- `.tsp` 파생 도메인 프로필 & 작성 표준 가이드: [config/profile.json](./config/profile.json) · [config/authoring-guide.json](./config/authoring-guide.json) · [docs/DOCUMENTATION-GUIDE.md](./docs/DOCUMENTATION-GUIDE.md)
- 공유 프롬프트 팩 & 2단계 DAG 청사진: [prompts/character-bible.prompt-pack.json](./prompts/character-bible.prompt-pack.json) · [blueprints/character-bible-procedure.procedure.json](./blueprints/character-bible-procedure.procedure.json)
- 문서 허브: [docs/README.md](./docs/README.md)

## 검증 커맨드

```bash
# 1. TypeSpec SSOT AST/IR 의미 검증 & 전체 산출물 컴파일 · BLAKE3 드리프트 검사
node packages/authoring-kit/dist/cli/index.js tsp inspect \
  --entry examples/authoring-oa-sdk/character-bible/tsp/character-bible.tsp --json

node packages/authoring-kit/dist/cli/index.js tsp check \
  --entry examples/authoring-oa-sdk/character-bible/tsp/character-bible.tsp \
  --out-dir examples/authoring-oa-sdk/character-bible/schemas \
  --models CharacterBibleFrontmatter,CharacterProfile,CharacterRelationship \
  --emit-types examples/authoring-oa-sdk/character-bible/generated/types.d.ts \
  --emit-guards examples/authoring-oa-sdk/character-bible/generated/guards \
  --emit-profile examples/authoring-oa-sdk/character-bible/config/profile.json \
  --emit-ir examples/authoring-oa-sdk/character-bible/generated/spec.ir.json \
  --emit-mermaid examples/authoring-oa-sdk/character-bible/generated/spec-graph.mmd --json

# 2. 가이드 / 청사진 / 핀 검증
node packages/authoring-kit/dist/cli/index.js guide check \
  --spec examples/authoring-oa-sdk/character-bible/config/authoring-guide.json \
  --file examples/authoring-oa-sdk/character-bible/docs/DOCUMENTATION-GUIDE.md --json
node packages/authoring-kit/dist/cli/index.js blueprint validate \
  --dir examples/authoring-oa-sdk/character-bible --json
node packages/authoring-kit/dist/cli/index.js pins verify \
  --registry examples/authoring-oa-sdk/character-bible/schemas/registry.json --json

# 3. md-meta-core 엄격 미싱링크 검증
node /Users/junwoobang/workflow/spec-management-platform/packages/platform-cli/dist/index.js meta check \
  --root "$(pwd)/examples/authoring-oa-sdk/character-bible/docs" \
  --domain-profile "$(pwd)/examples/authoring-oa-sdk/character-bible/config/profile.json" \
  --strict --json
```
