# Agent Catalog (`md-meta` + 단일 TypeSpec `.tsp` SSOT 전문 에이전트 정의)

Mastra Runtime + ACP v2 + MCP 기반 전문 에이전트 실행 시스템의 **정적 선언·계약·노출 매핑 계층**을 `@oa-sdk/authoring-kit/compiler`의 단일 `.tsp` SSOT와 `md-meta` 포맷으로 검증하는 참조 워크스페이스입니다.

- 아키텍처 설계 정본: [Mastra + ACP v2 + MCP + `md-meta` 통합 개념 가이드](../../../docs/guides/orchestration-mastra-acp-md-meta.md)
- 단일 TypeSpec SSOT (`// @md.*` Pragma 내장): [tsp/agent-catalog.tsp](./tsp/agent-catalog.tsp)
- `.tsp` 컴파일 레시피 · 레지스트리 · 프로필: [schemas/registry.json](./schemas/registry.json) · [config/profile.json](./config/profile.json) · [generated/spec-graph.mmd](./generated/spec-graph.mmd)
- 선언형 작성 가이드: [config/authoring-guide.json](./config/authoring-guide.json) · [docs/DOCUMENTATION-GUIDE.md](./docs/DOCUMENTATION-GUIDE.md)
- 위임 절차 청사진 (`stageKind: "agent-delegate"`): [blueprints/architecture-review.procedure.json](./blueprints/architecture-review.procedure.json)
- 문서 허브: [docs/README.md](./docs/README.md)

## 검증 커맨드

```bash
# 1. TypeSpec SSOT IR 의미 검증 & 18종 산출물 BLAKE3 드리프트 검사
node packages/authoring-kit/dist/cli/index.js tsp inspect \
  --entry examples/authoring-oa-sdk/agent-catalog/tsp/agent-catalog.tsp --json

node packages/authoring-kit/dist/cli/index.js tsp check \
  --entry examples/authoring-oa-sdk/agent-catalog/tsp/agent-catalog.tsp \
  --out-dir examples/authoring-oa-sdk/agent-catalog/schemas \
  --models AgentCatalogFrontmatter,SkillSpec,WorkflowContract,AgentProfile,ServiceExposure \
  --emit-types examples/authoring-oa-sdk/agent-catalog/generated/types.d.ts \
  --emit-guards examples/authoring-oa-sdk/agent-catalog/generated/guards \
  --emit-profile examples/authoring-oa-sdk/agent-catalog/config/profile.json \
  --emit-ir examples/authoring-oa-sdk/agent-catalog/generated/spec.ir.json \
  --emit-mermaid examples/authoring-oa-sdk/agent-catalog/generated/spec-graph.mmd --json

# 2. 가이드 / 청사진 / 레지스트리 핀 검증
node packages/authoring-kit/dist/cli/index.js guide check \
  --spec examples/authoring-oa-sdk/agent-catalog/config/authoring-guide.json \
  --file examples/authoring-oa-sdk/agent-catalog/docs/DOCUMENTATION-GUIDE.md --json
node packages/authoring-kit/dist/cli/index.js blueprint validate \
  --dir examples/authoring-oa-sdk/agent-catalog --json
node packages/authoring-kit/dist/cli/index.js pins verify \
  --registry examples/authoring-oa-sdk/agent-catalog/schemas/registry.json --json

# 3. md-meta-core 엄격 미싱링크 검증 (section-ref · resource-path · Axis A)
node /Users/junwoobang/workflow/spec-management-platform/packages/platform-cli/dist/index.js meta check \
  --root "$(pwd)/examples/authoring-oa-sdk/agent-catalog/docs" \
  --domain-profile "$(pwd)/examples/authoring-oa-sdk/agent-catalog/config/profile.json" \
  --strict --json
```
