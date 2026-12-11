# `@oa-sdk/authoring-kit` — Deprecated `@oa-sdk/auth-gateway` Compatibility Layer

이 디렉터리는 과거 `@oa-sdk/authoring-kit` 내부에 존재하던 AOP 커널(`./aop`), 멀티서피스 인증 엔진(`./auth`, `./auth-edge`), 조합형 게이트웨이의 **하위 호환 re-export 심만 격리**해 둔 영역입니다.

- **정본 패키지**: [`@oa-sdk/auth-gateway`](../../../../auth-gateway/README.md)
- **원리 정본 문서**: [AOP 인증 · 매트릭스 · 좌표 비트맵 & 게이트웨이 설계 원리](../../../../../docs/concepts/auth-gateway-principles.md)
- **내부 비의존 보장**: `@oa-sdk/authoring-kit`의 모든 내부 모듈(`vault/`, `transports.ts`, `tsp.ts`, `cli/`, `auth/filesystem.ts`, `auth/cli.ts`)과 `examples/authoring-oa-sdk/*`는 이 디렉터리에 **0건 의존**하며 `@oa-sdk/auth-gateway/*`를 직접 임포트합니다.

## 하위 호환 일괄 제거 절차 (5단계)

모든 하위 호환 연결 지점은 소스 코드에 `[COMPAT:AUTH-GATEWAY]` 마커로 표기되어 있습니다.

```bash
# 0. 남아 있는 모든 호환 연결 지점 확인
rg "COMPAT:AUTH-GATEWAY" packages/authoring-kit/
```

1. **격리 디렉터리 & 전용 회귀 테스트 삭제**:
   ```bash
   rm -rf packages/authoring-kit/src/compat/auth-gateway
   rm -f packages/authoring-kit/test/compat-auth-gateway.test.ts
   ```
2. **`[COMPAT:AUTH-GATEWAY]` 1줄 re-export 제거**:
   - `packages/authoring-kit/src/index.ts`
   - `packages/authoring-kit/src/auth/index.ts` (남는 것은 워크스페이스 전용 `filesystem.ts` · `cli.ts`만 유지)
   - `packages/authoring-kit/src/vault/edge.ts`
3. **패키지 엔트리포인트 & 번들 설정 정리**:
   - `packages/authoring-kit/package.json`: `exports`에서 `"./aop"`, `"./auth-edge"` 제거
   - `packages/authoring-kit/tsup.config.ts`: `// [COMPAT:AUTH-GATEWAY]` 표시된 `auth-edge`, `aop` 빌드 블록 제거 (`vault-edge`의 `noExternal: ['@oa-sdk/auth-gateway']`는 Cloudflare Worker 번들 독립성을 위해 유지)
4. **거버넌스 · 정본 인덱스 갱신**:
   ```bash
   pnpm --filter @oa-sdk/authoring-kit build
   pnpm run type-registry:write
   pnpm run check:api-index   # docs/internal/api-index.md에서 제거된 심볼 행 삭제
   ```
   - `docs/guides/library-entrypoints.md` 및 `packages/authoring-kit/README.md`에서 `./aop`, `./auth-edge` 제거 반영
5. **최종 게이트 확인**:
   ```bash
   pnpm run check:docs && pnpm run check:api-index && pnpm run type-registry:check && pnpm run ci:ops-gate -- --ci-portable
   ```
