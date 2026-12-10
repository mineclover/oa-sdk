# Evidence Flow Relationship Graph (`md-meta` Foundational Workspace)

`evidence-flow`의 계산 노드·2x2 포트·간선 가드·저장소·FSM 레지스터·목적/의무 증거 바인딩을 `@spec-platform/md-meta-core` 4종 레시피로 선언하고, `spec-platform meta` 기반 **2계층 미싱링크 검증**과 **Flow DSL v2.2 / `PurposeDocument` 결정적 투영**을 수행하는 실행 가능 기초 워크스페이스입니다.

- 전체 라이프사이클 및 규격 정본: [LIFECYCLE-ARCHITECTURE.md](../LIFECYCLE-ARCHITECTURE.md)
- 작성 표준 가이드 (`md-meta-authoring-guide/v1`): [docs/DOCUMENTATION-GUIDE.md](./docs/DOCUMENTATION-GUIDE.md) · [config/authoring-guide.json](./config/authoring-guide.json)
- 그래프 문서 허브: [docs/README.md](./docs/README.md)
- 도메인 프로필 (`collectHeadingsBySchema` + `ef-graph-semantics` 훅): [config/profile.json](./config/profile.json)
- 레시피 레지스트리 (4종 SHA-256 봉인): [schemas/registry.json](./schemas/registry.json)
- 참조 Flow DSL v2.2 원천: [specs/support-ticket-routing.flow](./specs/support-ticket-routing.flow)

## 구성 요소

1. **4종 스키마 레시피 (`schemas/`)**
   - [ef-node.recipe.json](./schemas/ef-node.recipe.json): 노드 · 경계(`EFN-*`) + 2x2 포트 계약
   - [ef-edge.recipe.json](./schemas/ef-edge.recipe.json): 유향 간선(`EFE-*`) + `fromNode`/`toNode` (`section-ref`)
   - [ef-store-fsm.recipe.json](./schemas/ef-store-fsm.recipe.json): 저장소 · FSM 레지스터(`EFS-*`) + 도달성 전이
   - [ef-evidence-binding.recipe.json](./schemas/ef-evidence-binding.recipe.json): 목적 · 의무 증거(`EFB-*`) + LINT-001/002 양방향 패리티
2. **2계층 미싱링크 검증 훅**: [scripts/check-ef-graph-semantics.mjs](./scripts/check-ef-graph-semantics.mjs) (`EF_PORT_NAME_MISMATCH`, `EF_UNWIRED_INPUT_PORT`, `EF_DEAD_END_OUTPUT_PORT`, `EF_UNRESOLVED_STORAGE_READ`, `EF_UNREACHABLE_FSM_STATE`, `EF_DEAD_END_FSM_SINK`, `EF_OPAQUE_EXTERNAL_GAP`)
3. **결정적 투영기**: [scripts/project-evidence-flow.mjs](./scripts/project-evidence-flow.mjs) — `md-meta` 그래프를 Flow DSL v2.2 + `PurposeDocument` JSON으로 투영하고 `evidence-studio-cli diagram`으로 검증합니다.

## 빠른 실행

```bash
node /Users/junwoobang/workflow/spec-management-platform/packages/platform-cli/dist/index.js meta check \
  --root examples/authoring-oa-sdk/evidence-flow-graph/docs \
  --domain-profile examples/authoring-oa-sdk/evidence-flow-graph/config/profile.json \
  --strict --json

node examples/authoring-oa-sdk/evidence-flow-graph/scripts/project-evidence-flow.mjs \
  --root examples/authoring-oa-sdk/evidence-flow-graph/docs \
  --schemas-dir examples/authoring-oa-sdk/evidence-flow-graph/schemas \
  --profile examples/authoring-oa-sdk/evidence-flow-graph/config/profile.json \
  --verify-cli --json
```
