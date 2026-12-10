---
title: Spec Pipeline Operations Runbook
---

# [[SpecPipelineOpsRunbook]]

`ttsc-doc` + `oa-sdk` + `@spec-platform/md-meta-core` 5단계 운영 파이프라인의 일상 점검·검증·장애 대응 런북입니다. 허브는 [Spec Ops Hub](../README.md), 마커 상세는 [Marker & Schema Reference](../reference/marker-and-schema-reference.md)를 참조하세요.

## 일일 5단계 파이프라인 검증 명령

```bash
# 1. 마커 프로필 + 도메인 프로필 엄격 검증
node /Users/junwoobang/workflow/spec-management-platform/packages/platform-cli/dist/index.js \
  meta profile validate \
  --profile /Users/junwoobang/workflow/oa-sdk/examples/authoring-oa-sdk/spec-ops/config/profile.json \
  --strict

# 2. Dual-Engine (ttsc-doc sync --check + doc audit) 검증
/Users/junwoobang/go/bin/ttsc-doc sync --check \
  --cwd /Users/junwoobang/workflow/oa-sdk/examples/authoring-oa-sdk/spec-ops
/Users/junwoobang/go/bin/ttsc-doc doc audit --strict \
  --cwd /Users/junwoobang/workflow/oa-sdk/examples/authoring-oa-sdk/spec-ops

# 3. md-meta Section-YAML 체크 · 쿼리 · 롤업 점검
node /Users/junwoobang/workflow/spec-management-platform/packages/platform-cli/dist/index.js \
  meta check \
  --root /Users/junwoobang/workflow/oa-sdk/examples/authoring-oa-sdk/spec-ops/docs \
  --domain-profile /Users/junwoobang/workflow/oa-sdk/examples/authoring-oa-sdk/spec-ops/config/profile.json \
  --strict

# 4. 통합 5단계 오퍼레이션 파이프라인 실행
cd /Users/junwoobang/workflow/oa-sdk
node --import tsx examples/authoring-oa-sdk/spec-ops/ops-pipeline.ts
```

## 컨텍스트 조회 및 섹션 편집 가드

- 작업 전 컨텍스트: `ttsc-doc wc "[[AuthoringInterfaceSpec]]" --cwd ...`
- 제약 전파 컨텍스트: `ttsc-doc dc "[[AuthoringInterfaceSpec#IF-003]]" --cwd ...`
- 섹션 메타 조회: `ttsc-doc route section-meta --schema interface-spec --cwd ...`
- **Axis A 소유권 보호**: `scenarios` 필드는 `#### 검증 시나리오` 헤딩이 소유하므로 `meta set` 직접 수정은 `FIELD_OWNED_BY_HEADING`으로 차단되며 `--route-to-heading` 플래그를 통해서만 안전하게 갱신할 수 있습니다.

## 3티어 모델 라우팅 및 게이트 에스컬레이션 운영 가이드

`src/model-routing.ts` (`resolveModelLadder`, `clampReasoningEffortForModel`, `formatGateRemediationFeedback`)와 `authoring-bench.ts`를 통해 작업 단계와 중요도에 따라 `gpt-6-luna (none)` → `gpt-6.1-terra (low)` → `gpt-6.2-sol (medium)` 3단계 모델·추론 강도를 자동 배정하고, 게이트 실패 시 복구 체크리스트를 붙여 상위 티어로 에스컬레이션합니다. (`--effort none|low|medium|high`로 고정 강도 측정 가능, `gpt-6.2-sol`의 `none` 요청은 자동으로 `low`로 보정됩니다.)

```bash
# 균형 기본 운영 (일상 스펙: luna@none / 신규·허브 문서: terra@low / 고품질·거버넌스: sol@medium)
node --import tsx examples/authoring-oa-sdk/spec-ops/authoring-bench.ts --routing tiered --quality balanced --runs 1 --retries 2

# 비용 최적화 (전 과제를 luna@none으로 시도하고 게이트 실패 시 terra@medium -> sol@medium 자동 승격)
node --import tsx examples/authoring-oa-sdk/spec-ops/authoring-bench.ts --routing tiered --quality cost-first --runs 1 --retries 2

# 고품질/중요 릴리스 (전 과제를 sol@medium으로 직접 라우팅)
node --import tsx examples/authoring-oa-sdk/spec-ops/authoring-bench.ts --routing tiered --quality high-quality --runs 1 --retries 1

# 특정 모델 + reasoning_effort 고정 측정
node --import tsx examples/authoring-oa-sdk/spec-ops/authoring-bench.ts --model gpt-6-luna --effort none --runs 2 --retries 1
```

---

## Backlinks

### Referenced By

- [[SpecOpsHub]] → docs/README.md:15

### Implemented By

- createAuthoringInterfaceBridge → src/authoring-service-bridge.ts:367
- authoring-service-bridge.ts (module) → src/authoring-service-bridge.ts:1
- model-routing.ts (module) → src/model-routing.ts:1

