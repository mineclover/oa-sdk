import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { generateClient } from '../../packages/client/src/index.js'
import { generateTypesFromSpec } from '../../packages/codegen/src/index.js'
import {
  type OasDocument,
  validateDocument,
} from '../../packages/parser/src/index.js'
import { generateRouter } from '../../packages/router/src/index.js'

export interface BuildAuthoringArtifactsOptions {
  outDir: string
  tspBin?: string
}

export interface BuiltAuthoringArtifacts {
  specPath: string
  spec: OasDocument
  typesPath: string
  clientPath: string
  routerPath: string
}

/**
 * Compiles the official `@typespec/http` + `@typespec/openapi3` (OpenAPI 3.2) spec for `/api/author/*`,
 * validates it through `@oa-sdk/parser`, and generates types, swappable-transport client SDK,
 * and a Hono router contract bundle.
 */
export function buildAuthoringOaSdkArtifacts(
  options: BuildAuthoringArtifactsOptions,
): BuiltAuthoringArtifacts {
  const exampleDir = resolve(import.meta.dirname)
  const repoRoot = resolve(exampleDir, '../..')
  const tspDir = join(exampleDir, 'typespec')
  const tspEntry = join(tspDir, 'main.tsp')
  const tspBin = options.tspBin ?? join(repoRoot, 'node_modules', '.bin', 'tsp')

  if (!existsSync(tspBin)) {
    throw new Error(`TypeSpec compiler not found at ${tspBin}`)
  }

  mkdirSync(options.outDir, { recursive: true })
  const emitterOutDir = join(options.outDir, 'tsp-out')
  mkdirSync(emitterOutDir, { recursive: true })

  execFileSync(
    tspBin,
    [
      'compile',
      tspEntry,
      '--config',
      join(tspDir, 'tspconfig.yaml'),
      '--output-dir',
      emitterOutDir,
    ],
    { cwd: repoRoot, stdio: 'pipe' },
  )

  const emittedCandidates = [
    join(emitterOutDir, '@typespec', 'openapi3', 'openapi.3.2.yaml'),
    join(emitterOutDir, 'openapi.3.2.yaml'),
  ]
  const emittedSpecPath = emittedCandidates.find((p) => existsSync(p))
  if (!emittedSpecPath) {
    throw new Error(
      `OpenAPI 3.2 artifact was not emitted by tsp under ${emitterOutDir}`,
    )
  }

  const rawYaml = readFileSync(emittedSpecPath, 'utf8')
  const specPath = join(options.outDir, 'openapi.3.2.yaml')
  writeFileSync(specPath, rawYaml, 'utf8')

  const spec = parseYaml(rawYaml) as OasDocument
  const validation = validateDocument(spec, {
    basePath: specPath,
    requireOpenApi32: true,
  })
  if (!validation.valid) {
    throw new Error(
      `Emitted TypeSpec OpenAPI 3.2 validation failed: ${validation.summary}`,
    )
  }

  const typesCode = generateTypesFromSpec(spec, {
    basePath: specPath,
    banner: false,
  })
  const clientCode = generateClient(spec, {
    basePath: specPath,
    banner: false,
    typesImport: './types.js',
  })
  const routerCode = generateRouter(spec, {
    basePath: specPath,
    banner: false,
    target: 'hono',
    typesImport: './types.js',
  })

  const typesPath = join(options.outDir, 'types.ts')
  const clientPath = join(options.outDir, 'client.ts')
  const routerPath = join(options.outDir, 'router.ts')

  writeFileSync(typesPath, typesCode, 'utf8')
  writeFileSync(clientPath, clientCode, 'utf8')
  writeFileSync(routerPath, routerCode, 'utf8')

  return {
    specPath,
    spec,
    typesPath,
    clientPath,
    routerPath,
  }
}
