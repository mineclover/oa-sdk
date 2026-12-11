import { defineConfig } from 'tsup'

export default defineConfig([
  {
    entry: [
      'src/index.ts',
      'src/guide.ts',
      'src/hash-spec-v1.ts',
      'src/pins.ts',
      'src/transports.ts',
      'src/prompt-pack.ts',
      'src/blueprint.ts',
      'src/routing.ts',
      'src/tsp.ts',
      'src/compiler/index.ts',
      'src/scanner.ts',
      'src/vault/index.ts',
      'src/auth/index.ts',
      'src/cli/index.ts',
    ],
    format: ['esm'],
    dts: true,
    outDir: 'dist',
  },
  {
    entry: { edge: 'src/vault/edge.ts' },
    format: ['esm'],
    dts: true,
    outDir: 'dist/vault-edge',
    noExternal: ['@oa-sdk/auth-gateway'],
  },
  // [COMPAT:AUTH-GATEWAY] Delete this block when dropping `@oa-sdk/authoring-kit/auth-edge`
  {
    entry: { edge: 'src/compat/auth-gateway/edge.ts' },
    format: ['esm'],
    dts: true,
    outDir: 'dist/auth-edge',
    noExternal: ['@oa-sdk/auth-gateway'],
  },
  // [COMPAT:AUTH-GATEWAY] Delete this block when dropping `@oa-sdk/authoring-kit/aop`
  {
    entry: { index: 'src/compat/auth-gateway/aop.ts' },
    format: ['esm'],
    dts: true,
    outDir: 'dist/aop',
    noExternal: ['@oa-sdk/auth-gateway'],
  },
])
