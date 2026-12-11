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
  {
    entry: { edge: 'src/auth/edge.ts' },
    format: ['esm'],
    dts: true,
    outDir: 'dist/auth-edge',
    noExternal: ['@oa-sdk/auth-gateway'],
  },
  {
    entry: { index: 'src/aop/index.ts' },
    format: ['esm'],
    dts: true,
    outDir: 'dist/aop',
    noExternal: ['@oa-sdk/auth-gateway'],
  },
])
