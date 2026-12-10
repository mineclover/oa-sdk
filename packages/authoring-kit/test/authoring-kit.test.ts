import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

import { loadProcedureBlueprint, validateProcedureBlueprint } from '../src/blueprint.js'
import {
  AUTHORING_GUIDE_FORMAT,
  checkAuthoringGuideDrift,
  CORE_MD_META_AUTHORING_GUIDE,
  exportAuthoringGuideJsonSchema,
  formatRemediationFromGuide,
  loadAuthoringGuideSpec,
  mergeAuthoringGuideSpecs,
  renderAuthoringGuideMarkdown,
  renderAuthoringGuidePrompt,
  syncAuthoringGuideMarkdown,
  validateAuthoringGuideSpec,
} from '../src/guide.js'
import { verifyMdMetaRegistryPins } from '../src/pins.js'
import { CORE_MD_META_PROMPT_PACK } from '../src/prompt-pack.js'
import {
  AuthoringSpecIrZodSchema,
  compileAuthoringSpecPipeline,
  createDefaultTspEmitterRegistry,
  createSealedEmittedArtifact,
  executeAgentDelegationTransport,
  inspectAuthoringSpecIr,
  resolveCliBinaryBundlePath,
  resolveMcpServerBundlePath,
  scaffoldDomainTypeSpec,
  checkAuthoringTypeSpecDrift,
  compileAuthoringTypeSpec,
} from '../src/index.js'

const PKG_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(PKG_ROOT, '../..')
const CLI_ENTRY = join(PKG_ROOT, 'dist/cli/index.js')

const SPEC_OPS_GUIDE_JSON = join(
  REPO_ROOT,
  'examples/authoring-oa-sdk/spec-ops/config/authoring-guide.json',
)
const SPEC_OPS_GUIDE_MD = join(
  REPO_ROOT,
  'examples/authoring-oa-sdk/spec-ops/docs/DOCUMENTATION-GUIDE.md',
)
const EF_GUIDE_JSON = join(
  REPO_ROOT,
  'examples/authoring-oa-sdk/evidence-flow-graph/config/authoring-guide.json',
)
const EF_GUIDE_MD = join(
  REPO_ROOT,
  'examples/authoring-oa-sdk/evidence-flow-graph/docs/DOCUMENTATION-GUIDE.md',
)

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('@oa-sdk/authoring-kit standard guide & library suite', () => {
  it('Test 1: validates md-meta-authoring-guide/v1, exports draft-2020-12 JSON Schema, merges overrides, and renders markdown/prompts', () => {
    const coreValidation = validateAuthoringGuideSpec(CORE_MD_META_AUTHORING_GUIDE)
    expect(coreValidation.valid).toBe(true)

    const schema = exportAuthoringGuideJsonSchema()
    expect(schema.$id).toBe('https://oa-sdk.local/schemas/md-meta-authoring-guide.v1.schema.json')
    expect(schema.title).toBe(AUTHORING_GUIDE_FORMAT)
    expect(schema.type).toBe('object')

    const customExt = {
      ...CORE_MD_META_AUTHORING_GUIDE,
      id: 'custom-guide',
      rules: [
        {
          id: 'core-no-placeholders',
          title: 'Strict Custom Placeholder Ban',
          summary: 'Overridden placeholder rule summary.',
          severity: 'error' as const,
          gateCode: 'OPEN_SLOT_PLACEHOLDER',
        },
        {
          id: 'custom-rule',
          title: 'Custom Rule',
          summary: 'Additional domain rule.',
          severity: 'warning' as const,
        },
      ],
      minimalTemplates: [
        {
          id: 'custom-tpl',
          title: 'Custom Minimal Skeleton',
          targetPathPattern: 'docs/*.md',
          instructions: 'Use this skeleton.',
          fencedMarkdown: '```yaml meta schema=example\nid: EX-01\n```',
          lightweightModelReady: true,
        },
      ],
      remediationTable: [
        {
          code: 'CUSTOM_ERR',
          cause: 'Missing custom field',
          immediateFix: 'Add the required custom field',
        },
      ],
    }

    const merged = mergeAuthoringGuideSpecs(CORE_MD_META_AUTHORING_GUIDE, customExt)
    const overridden = merged.rules.find((r) => r.id === 'core-no-placeholders')
    expect(overridden?.title).toBe('Strict Custom Placeholder Ban')
    expect(merged.rules.some((r) => r.id === 'custom-rule')).toBe(true)
    expect(merged.rules.some((r) => r.id === 'core-axis-a-ownership')).toBe(true)

    const unmarked = renderAuthoringGuideMarkdown(merged, { includeMarkers: false })
    const marked = renderAuthoringGuideMarkdown(merged, { includeMarkers: true })
    expect(marked).toContain('<!-- oa-authoring-guide:start -->')
    expect(marked).toContain('<!-- oa-authoring-guide:end -->')
    expect(unmarked).not.toContain('<!-- oa-authoring-guide:start -->')
    expect(unmarked).toContain('````markdown')

    const promptText = renderAuthoringGuidePrompt(merged, { includeRouting: true })
    expect(promptText).toContain('AUTHORING GUIDE STANDARD: custom-guide')
    expect(promptText).toContain('## MODEL TIER ROUTING')

    const remediation = formatRemediationFromGuide(merged, ['CUSTOM_ERR'])
    expect(remediation).toContain('CUSTOM_ERR')
    expect(remediation).toContain('Add the required custom field')
  })

  it('Test 2: syncAuthoringGuideMarkdown preserves ttsc-doc guidebook & Backlinks and checkAuthoringGuideDrift detects 1-section RapidHash V3 edits', () => {
    const dir = makeTempDir('authoring-guide-sync-')
    const mdPath = join(dir, 'DOCUMENTATION-GUIDE.md')
    const spec = loadAuthoringGuideSpec(SPEC_OPS_GUIDE_JSON)

    const seed = [
      '---',
      'title: Project Guide',
      '---',
      '',
      '# [[DocumentationGuide]]',
      '',
      '<!-- ttsc-doc:guidebook:start -->',
      'TTSC DOC PRESERVED BODY',
      '<!-- ttsc-doc:guidebook:end -->',
      '',
      '---',
      '',
      '## Backlinks',
      '',
      '- [[SpecOpsHub]] -> docs/README.md:17',
      '',
    ].join('\n')
    writeFileSync(mdPath, seed, 'utf8')

    const syncRes = syncAuthoringGuideMarkdown(mdPath, spec)
    expect(syncRes.changed).toBe(true)
    expect(syncRes.docSeal.startsWith('b3:')).toBe(true)
    expect(syncRes.sectionCount).toBeGreaterThanOrEqual(5)

    const updated = readFileSync(mdPath, 'utf8')
    expect(updated).toContain('<!-- oa-authoring-guide:start -->')
    expect(updated).toContain('<!-- ttsc-doc:guidebook:start -->\nTTSC DOC PRESERVED BODY\n<!-- ttsc-doc:guidebook:end -->')
    expect(updated).toContain('## Backlinks\n\n- [[SpecOpsHub]] -> docs/README.md:17')

    const cleanCheck = checkAuthoringGuideDrift(mdPath, spec)
    expect(cleanCheck.ok).toBe(true)
    expect(cleanCheck.actualSeal).toBe(cleanCheck.expectedSeal)

    // Mutate one line inside rendered guide markers -> BLAKE3 + RapidHash V3 detect the exact modified section
    const mutated = updated.replace('`[[Checkpoint]]`', '`[[MutatedCheckpoint]]`')
    writeFileSync(mdPath, mutated, 'utf8')
    const dirtyCheck = checkAuthoringGuideDrift(mdPath, spec)
    expect(dirtyCheck.ok).toBe(false)
    expect(dirtyCheck.actualSeal).not.toBe(dirtyCheck.expectedSeal)
    expect(dirtyCheck.sectionDiff?.modified.length).toBeGreaterThan(0)
  })

  it('Test 3: verifies zero drift on live workspace DOCUMENTATION-GUIDE.md files', () => {
    const specOpsGuide = loadAuthoringGuideSpec(SPEC_OPS_GUIDE_JSON)
    const specOpsDrift = checkAuthoringGuideDrift(SPEC_OPS_GUIDE_MD, specOpsGuide)
    expect(specOpsDrift.ok).toBe(true)

    const efGuide = loadAuthoringGuideSpec(EF_GUIDE_JSON)
    const efDrift = checkAuthoringGuideDrift(EF_GUIDE_MD, efGuide)
    expect(efDrift.ok).toBe(true)
  })

  it('Test 4: imports all 8 built dist/ entrypoints and verifies key runtime functions', async () => {
    const [rootMod, guideMod, hashMod, pinsMod, transportsMod, packMod, bpMod, routingMod] =
      await Promise.all([
        import(join(PKG_ROOT, 'dist/index.js')),
        import(join(PKG_ROOT, 'dist/guide.js')),
        import(join(PKG_ROOT, 'dist/hash-spec-v1.js')),
        import(join(PKG_ROOT, 'dist/pins.js')),
        import(join(PKG_ROOT, 'dist/transports.js')),
        import(join(PKG_ROOT, 'dist/prompt-pack.js')),
        import(join(PKG_ROOT, 'dist/blueprint.js')),
        import(join(PKG_ROOT, 'dist/routing.js')),
      ])

    expect(typeof rootMod.syncAuthoringGuideMarkdown).toBe('function')
    expect(typeof guideMod.loadAuthoringGuideSpec).toBe('function')
    expect(hashMod.formatRapidHashV3(hashMod.rapidHashV3(new Uint8Array(0), 0n))).toBe(
      'rh3:0338dc4be2cecdae',
    )
    expect(hashMod.formatBlake3Seal(hashMod.blake3Unkeyed(new Uint8Array(0)))).toBe(
      'b3:af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262',
    )
    expect(typeof pinsMod.verifyMdMetaRegistryPins).toBe('function')
    expect(transportsMod.isLoopbackHttpUrl('http://127.0.0.1:4173')).toBe(true)
    expect(packMod.createDefaultPromptPackRegistry().hasPack('core-md-meta-pack')).toBe(true)
    expect(typeof bpMod.validateProcedureBlueprint).toBe('function')
    expect(routingMod.resolveModelLadder({ stage: 'routine-spec-edit' }).primaryModel).toBe(
      'gpt-6-luna',
    )
  })

  it('Test 5: exercises built dist/cli/index.js (guide render/check/sync, blueprint validate, seal)', () => {
    const rendered = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_ENTRY, 'guide', 'render', '--spec', SPEC_OPS_GUIDE_JSON, '--prompt', '--json'],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; id: string; content: string }
    expect(rendered.ok).toBe(true)
    expect(rendered.id).toBe('spec-ops-authoring-guide')
    expect(rendered.content).toContain('spec-ops-authoring-guide')

    const cleanCheck = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_ENTRY, 'guide', 'check', '--spec', SPEC_OPS_GUIDE_JSON, '--file', SPEC_OPS_GUIDE_MD, '--json'],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean }
    expect(cleanCheck.ok).toBe(true)

    const dir = makeTempDir('cli-guide-')
    const tempGuide = join(dir, 'GUIDE.md')
    const synced = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_ENTRY, 'guide', 'sync', '--spec', EF_GUIDE_JSON, '--file', tempGuide, '--json'],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; docSeal: string }
    expect(synced.ok).toBe(true)
    expect(synced.docSeal.startsWith('b3:')).toBe(true)

    // Introduce drift inside the managed marker block and assert CLI `guide check` exits non-zero (1)
    writeFileSync(
      tempGuide,
      readFileSync(tempGuide, 'utf8').replace('Axis A', 'Axis Z_DRIFTED'),
      'utf8',
    )
    const driftProc = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'guide', 'check', '--spec', EF_GUIDE_JSON, '--file', tempGuide, '--json'],
      { encoding: 'utf8' },
    )
    expect(driftProc.status).toBe(1)

    const bpValidation = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI_ENTRY,
          'blueprint',
          'validate',
          '--dir',
          join(REPO_ROOT, 'examples/authoring-oa-sdk/spec-ops-agent-evals'),
          '--json',
        ],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; count: number }
    expect(bpValidation.ok).toBe(true)
    expect(bpValidation.count).toBe(3)

    const sealed = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_ENTRY, 'seal', '--file', SPEC_OPS_GUIDE_MD, '--markdown-sections', '--json'],
        { encoding: 'utf8' },
      ),
    ) as {
      ok: boolean
      transferSeal: string
      sectionReport: { doc_seal: string; sections: { hash: string }[] }
    }
    expect(sealed.ok).toBe(true)
    expect(sealed.transferSeal.startsWith('b3:')).toBe(true)
    expect(sealed.sectionReport.doc_seal.startsWith('b3:')).toBe(true)
    expect(sealed.sectionReport.sections.every((s) => s.hash.startsWith('rh3:'))).toBe(true)
  })

  it('Test 6: compiles core tsp/main.tsp SSOT, checks 0 drift, and validates real configs with zero-eval standalone guards', async () => {
    const coreEntry = join(PKG_ROOT, 'tsp/main.tsp')
    const schemasDir = join(PKG_ROOT, 'schemas')

    const drift = await checkAuthoringTypeSpecDrift({
      entrypoint: coreEntry,
      outDir: schemasDir,
      models: ['AuthoringGuideSpec', 'PromptPack', 'ProcedureBlueprint'],
      fileNamesByModel: {
        AuthoringGuideSpec: 'authoring-guide.v1.schema.json',
        PromptPack: 'prompt-pack.v1.schema.json',
        ProcedureBlueprint: 'procedure-blueprint.v1.schema.json',
      },
      schemaIdsByModel: {
        AuthoringGuideSpec: 'https://oa-sdk.local/schemas/md-meta-authoring-guide.v1.schema.json',
        PromptPack: 'https://oa-sdk.local/schemas/md-meta-prompt-pack.v1.schema.json',
        ProcedureBlueprint: 'https://oa-sdk.local/schemas/md-meta-procedure-blueprint.v1.schema.json',
      },
    })
    expect(drift.ok).toBe(true)
    expect(drift.checkedCount).toBe(3)
    expect(drift.issues).toEqual([])

    const dir = makeTempDir('core-tsp-guards-')
    const guardsDir = join(dir, 'guards')
    const compiled = await compileAuthoringTypeSpec({
      entrypoint: coreEntry,
      outDir: join(dir, 'schemas'),
      models: ['AuthoringGuideSpec', 'PromptPack', 'ProcedureBlueprint'],
      emitTypesPath: join(dir, 'types.d.ts'),
      emitGuardsDir: guardsDir,
    })
    expect(compiled.ok).toBe(true)
    expect(existsSync(join(guardsDir, 'guards.js'))).toBe(true)

    const guardsMod = await import(`${pathToFileURL(join(guardsDir, 'guards.js')).href}?t=${Date.now()}`)
    const specOpsGuideRaw = JSON.parse(readFileSync(SPEC_OPS_GUIDE_JSON, 'utf8'))
    const efBp = loadProcedureBlueprint(
      join(REPO_ROOT, 'examples/authoring-oa-sdk/evidence-flow-graph/blueprints/evidence-flow-procedure.procedure.json'),
    )
    const charBp = loadProcedureBlueprint(
      join(REPO_ROOT, 'examples/authoring-oa-sdk/character-bible/blueprints/character-bible-procedure.procedure.json'),
    )

    expect(guardsMod.isAuthoringGuideSpec(specOpsGuideRaw)).toBe(true)
    expect(guardsMod.isAuthoringGuideSpec(CORE_MD_META_AUTHORING_GUIDE)).toBe(true)
    expect(guardsMod.isAuthoringGuideSpec({ ...specOpsGuideRaw, format: 'wrong' })).toBe(false)
    expect(guardsMod.isPromptPack(CORE_MD_META_PROMPT_PACK)).toBe(true)
    expect(guardsMod.isProcedureBlueprint(efBp)).toBe(true)
    expect(guardsMod.isProcedureBlueprint(charBp)).toBe(true)
    expect(guardsMod.isProcedureBlueprint({ ...charBp, stages: [] })).toBe(false)
  })

  it('Test 7: exercises oa-authoring tsp scaffold/compile/check CLI including --recipes-meta and drift detection', async () => {
    const dir = makeTempDir('cli-tsp-')
    const tspPath = join(dir, 'ops-domain.tsp')
    const outSchemas = join(dir, 'schemas')
    const outTypes = join(dir, 'generated/types.d.ts')
    const outGuards = join(dir, 'generated/guards')
    const metaPath = join(dir, 'recipes.meta.json')

    const scaffoldRes = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_ENTRY, 'tsp', 'scaffold', '--domain', 'release-ops', '--prefix', 'REL', '--out', tspPath, '--json'],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; content: string }
    expect(scaffoldRes.ok).toBe(true)
    expect(existsSync(tspPath)).toBe(true)
    expect(scaffoldRes.content).toContain('model ReleaseOpsItem')

    // Also test programmatic helper directly
    expect(scaffoldDomainTypeSpec({ domainId: 'mini-app' })).toContain('model MiniAppItem')

    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          format: 'md-meta-tsp-recipes/v1',
          recipes: [
            {
              id: 'release-ops-item',
              name: 'Release Ops Item',
              description: 'Release ops item recipe derived from TypeSpec',
              purpose: 'Test TypeSpec recipe derivation',
              frontmatterModel: 'ReleaseOpsFrontmatter',
              sectionModel: 'ReleaseOpsItem',
              sectionFieldMeta: {
                id: { role: 'identity' },
                status: { role: 'status', writable: true },
              },
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    )

    const compileOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI_ENTRY,
          'tsp',
          'compile',
          '--entry',
          tspPath,
          '--out-dir',
          outSchemas,
          '--models',
          'ReleaseOpsItem,ReleaseOpsLink',
          '--emit-types',
          outTypes,
          '--emit-guards',
          outGuards,
          '--recipes-meta',
          metaPath,
          '--json',
        ],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; manifestTransferSeal: string; emittedFiles: { kind: string }[] }
    expect(compileOut.ok).toBe(true)
    expect(compileOut.manifestTransferSeal.startsWith('b3:')).toBe(true)
    expect(compileOut.emittedFiles.some((f) => f.kind === 'md-meta-registry')).toBe(true)
    expect(verifyMdMetaRegistryPins(join(outSchemas, 'registry.json')).valid).toBe(true)

    const cleanCheck = JSON.parse(
      execFileSync(
        process.execPath,
        [
          CLI_ENTRY,
          'tsp',
          'check',
          '--entry',
          tspPath,
          '--out-dir',
          outSchemas,
          '--models',
          'ReleaseOpsItem,ReleaseOpsLink',
          '--emit-types',
          outTypes,
          '--emit-guards',
          outGuards,
          '--recipes-meta',
          metaPath,
          '--json',
        ],
        { encoding: 'utf8' },
      ),
    ) as { ok: boolean; issues: unknown[] }
    expect(cleanCheck.ok).toBe(true)
    expect(cleanCheck.issues).toEqual([])

    // Mutate emitted schema and assert exit code 1 on `tsp check`
    const targetSchema = join(outSchemas, 'ReleaseOpsItem.schema.json')
    writeFileSync(targetSchema, readFileSync(targetSchema, 'utf8') + '\n', 'utf8')
    const driftProc = spawnSync(
      process.execPath,
      [
        CLI_ENTRY,
        'tsp',
        'check',
        '--entry',
        tspPath,
        '--out-dir',
        outSchemas,
        '--models',
        'ReleaseOpsItem,ReleaseOpsLink',
        '--emit-types',
        outTypes,
        '--emit-guards',
        outGuards,
        '--recipes-meta',
        metaPath,
        '--json',
      ],
      { encoding: 'utf8' },
    )
    expect(driftProc.status).toBe(1)
  })

  it('Test 8: validates examples/authoring-oa-sdk/character-bible single-file .tsp SSOT, guide, blueprint, pins, and runtime guards', async () => {
    const charDir = join(REPO_ROOT, 'examples/authoring-oa-sdk/character-bible')
    const tspDrift = await checkAuthoringTypeSpecDrift({
      entrypoint: join(charDir, 'tsp/character-bible.tsp'),
      outDir: join(charDir, 'schemas'),
      models: ['CharacterBibleFrontmatter', 'CharacterProfile', 'CharacterRelationship'],
      emitTypesPath: join(charDir, 'generated/types.d.ts'),
      emitGuardsDir: join(charDir, 'generated/guards'),
      emitProfilePath: join(charDir, 'config/profile.json'),
      emitIrPath: join(charDir, 'generated/spec.ir.json'),
      emitMermaidPath: join(charDir, 'generated/spec-graph.mmd'),
    })
    expect(tspDrift.ok).toBe(true)
    expect(tspDrift.checkedCount).toBe(14)

    const guideSpec = loadAuthoringGuideSpec(join(charDir, 'config/authoring-guide.json'))
    expect(checkAuthoringGuideDrift(join(charDir, 'docs/DOCUMENTATION-GUIDE.md'), guideSpec).ok).toBe(
      true,
    )
    expect(
      validateProcedureBlueprint(
        loadProcedureBlueprint(join(charDir, 'blueprints/character-bible-procedure.procedure.json')),
      ).valid,
    ).toBe(true)
    expect(verifyMdMetaRegistryPins(join(charDir, 'schemas/registry.json')).valid).toBe(true)

    const guardsMod = await import(
      `${pathToFileURL(join(charDir, 'generated/guards/guards.js')).href}?t=${Date.now()}`
    )
    expect(
      guardsMod.isCharacterProfile({
        id: 'CHAR-SERA',
        displayName: '세라 반스',
        role: 'protagonist',
        archetype: 'Reluctant Strategist',
        faction: 'Dawn Watch',
        status: 'active',
      }),
    ).toBe(true)
    expect(
      guardsMod.isCharacterRelationship({
        id: 'REL-SERA-KAEL',
        fromCharacter: 'CHAR-SERA',
        toCharacter: 'CHAR-KAEL',
        relationKind: 'ally',
        tension: 'high',
        status: 'active',
      }),
    ).toBe(true)
    expect(
      guardsMod.isCharacterRelationship({
        id: 'BAD-ID',
        fromCharacter: 'CHAR-SERA',
        toCharacter: 'CHAR-KAEL',
        relationKind: 'ally',
        tension: 'high',
        status: 'active',
      }),
    ).toBe(false)
  })

  it('Test 9: inspects single-file character-bible.tsp into canonical authoring-tsp-ir/v1 IR and Mermaid graph', async () => {
    const charTsp = join(REPO_ROOT, 'examples/authoring-oa-sdk/character-bible/tsp/character-bible.tsp')
    const inspected = await inspectAuthoringSpecIr({ entrypoint: charTsp })
    expect(inspected.ok).toBe(true)
    expect(AuthoringSpecIrZodSchema.safeParse(inspected.ir).success).toBe(true)
    expect(inspected.ir.recipes.map((r) => r.id)).toEqual(['char-profile', 'char-relation'])
    expect(inspected.ir.relations).toHaveLength(2)
    expect(inspected.ir.relations.every((r) => r.targetRecipeIds.includes('char-profile'))).toBe(true)
    expect(inspected.ir.rootObserverRecipes).toEqual(['char-relation'])
    expect(inspected.validation.errors).toEqual([])
    expect(inspected.mermaid).toContain('flowchart LR')
    expect(inspected.mermaid).toContain('char_relation -->|"fromCharacter (section)"| char_profile')
  })

  it('Test 10: fail-closed semantic analyzer detects Axis A shadow, dangling ref target, missing identity, unknown frontmatter, invalid pragma, and duplicate recipe', async () => {
    const dir = makeTempDir('tsp-sem-errors-')

    const shadowTsp = join(dir, 'shadow.tsp')
    writeFileSync(
      shadowTsp,
      [
        '// @md.recipe id=bad-shadow name="Shadow"',
        '// @md.prose id=bio labels="소개|Bio"',
        'model BadShadow {',
        '  // @md.field role=identity',
        '  id: string;',
        '  bio: string;',
        '}',
      ].join('\n'),
      'utf8',
    )
    const shadowRes = await inspectAuthoringSpecIr({ entrypoint: shadowTsp })
    expect(shadowRes.ok).toBe(false)
    expect(shadowRes.validation.errors.some((e) => e.code === 'TSP_IR_AXIS_A_PROSE_SHADOW')).toBe(true)
    await expect(
      compileAuthoringSpecPipeline({ entrypoint: shadowTsp, outDir: join(dir, 'out-shadow') }),
    ).rejects.toThrow(/TSP_IR_AXIS_A_PROSE_SHADOW/)

    const brokenRefTsp = join(dir, 'broken.tsp')
    writeFileSync(
      brokenRefTsp,
      [
        '// @md.recipe id=dup name="R1" frontmatter=MissingFrontmatter',
        'model M1 {',
        '  // @md.field role=category',
        '  title: string;',
        '  // @md.field role=section-ref refKind=section targetSchemas=ghost-recipe',
        '  refId: string;',
        '}',
        '// @md.recipe id=dup name="R2"',
        'model M2 {',
        '  // @md.field column="Unclosed',
        '  name: string;',
        '}',
      ].join('\n'),
      'utf8',
    )
    const brokenRes = await inspectAuthoringSpecIr({ entrypoint: brokenRefTsp })
    expect(brokenRes.ok).toBe(false)
    const codes = new Set(brokenRes.validation.errors.map((e) => e.code))
    expect(codes.has('TSP_IR_INVALID_PRAGMA_SYNTAX')).toBe(true)
    expect(codes.has('TSP_IR_DUPLICATE_RECIPE_ID')).toBe(true)
    expect(codes.has('TSP_IR_UNKNOWN_FRONTMATTER_MODEL')).toBe(true)
    expect(codes.has('TSP_IR_MISSING_IDENTITY_FIELD')).toBe(true)
    expect(codes.has('TSP_IR_UNKNOWN_REF_TARGET_RECIPE')).toBe(true)
  })

  it('Test 11: supports custom TspTargetEmitter plugin and CLI `tsp inspect` (exit 0 clean / exit 1 invalid)', async () => {
    const dir = makeTempDir('tsp-custom-emitter-')
    const tspPath = join(dir, 'incident.tsp')
    writeFileSync(
      tspPath,
      scaffoldDomainTypeSpec({ domainId: 'incident', idPrefix: 'INC' }),
      'utf8',
    )

    const registry = createDefaultTspEmitterRegistry().register({
      id: 'summary-txt',
      emit(ctx) {
        return [
          createSealedEmittedArtifact({
            kind: 'custom',
            targetId: 'summary-txt',
            filePath: join(ctx.options.outDir, 'summary.txt'),
            content: `domain=${ctx.ir.domain.id};recipes=${ctx.ir.recipes.map((r) => r.id).join(',')}`,
          }),
        ]
      },
    })

    const res = await compileAuthoringSpecPipeline({
      entrypoint: tspPath,
      outDir: join(dir, 'out'),
      emitProfilePath: join(dir, 'profile.json'),
      emitIrPath: join(dir, 'spec.ir.json'),
      emitMermaidPath: join(dir, 'spec.mmd'),
      targets: ['json-schema', 'md-meta-recipes', 'domain-profile', 'ir-json', 'mermaid-graph', 'summary-txt'],
      registry,
    })
    expect(res.ok).toBe(true)
    expect(readFileSync(join(dir, 'out/summary.txt'), 'utf8').trim()).toBe(
      'domain=incident;recipes=incident-item,incident-relation',
    )

    const inspectOk = JSON.parse(
      execFileSync(process.execPath, [CLI_ENTRY, 'tsp', 'inspect', '--entry', tspPath, '--json'], {
        encoding: 'utf8',
      }),
    ) as { ok: boolean; ir: { recipes: { id: string }[] } }
    expect(inspectOk.ok).toBe(true)
    expect(inspectOk.ir.recipes.map((r) => r.id)).toEqual(['incident-item', 'incident-relation'])

    const badTsp = join(dir, 'bad.tsp')
    writeFileSync(badTsp, '// @md.recipe id=no-id\nmodel Bad { title: string; }\n', 'utf8')
    const inspectFail = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'tsp', 'inspect', '--entry', badTsp, '--json'],
      { encoding: 'utf8' },
    )
    expect(inspectFail.status).toBe(1)
  })

  it('Test 12: verifies agent-catalog .tsp SSOT, agent-delegate transport invariants (completed != validated), and pluggable custom CLI/MCP resolvers', async () => {
    const agentCatalogDir = join(REPO_ROOT, 'examples/authoring-oa-sdk/agent-catalog')
    const entry = join(agentCatalogDir, 'tsp/agent-catalog.tsp')

    const inspected = await inspectAuthoringSpecIr({ entrypoint: entry })
    expect(inspected.ok).toBe(true)
    expect(inspected.ir.recipes.map((r) => r.id)).toEqual([
      'agent-profile',
      'service-exposure',
      'skill-spec',
      'workflow-contract',
    ])
    expect(inspected.ir.rootObserverRecipes).toEqual(['service-exposure'])
    expect(inspected.validation.errors).toEqual([])

    const drift = await checkAuthoringTypeSpecDrift({
      entrypoint: entry,
      outDir: join(agentCatalogDir, 'schemas'),
      models: [
        'AgentCatalogFrontmatter',
        'SkillSpec',
        'WorkflowContract',
        'AgentProfile',
        'ServiceExposure',
      ],
      emitTypesPath: join(agentCatalogDir, 'generated/types.d.ts'),
      emitGuardsDir: join(agentCatalogDir, 'generated/guards'),
      emitProfilePath: join(agentCatalogDir, 'config/profile.json'),
      emitIrPath: join(agentCatalogDir, 'generated/spec.ir.json'),
      emitMermaidPath: join(agentCatalogDir, 'generated/spec-graph.mmd'),
    })
    expect(drift.ok).toBe(true)

    const guideSpec = loadAuthoringGuideSpec(join(agentCatalogDir, 'config/authoring-guide.json'))
    expect(checkAuthoringGuideDrift(join(agentCatalogDir, 'docs/DOCUMENTATION-GUIDE.md'), guideSpec).ok).toBe(true)
    expect(verifyMdMetaRegistryPins(join(agentCatalogDir, 'schemas/registry.json')).valid).toBe(true)

    const bp = loadProcedureBlueprint(join(agentCatalogDir, 'blueprints/architecture-review.procedure.json'))
    expect(validateProcedureBlueprint(bp).valid).toBe(true)

    // Custom CLI / MCP resolvers work without hardcoded domain unions
    expect(
      resolveCliBinaryBundlePath('schema-validator', {
        'schema-validator': '/tmp/custom/schema-validator.mjs',
      }),
    ).toBe('/tmp/custom/schema-validator.mjs')
    expect(
      resolveMcpServerBundlePath('document-repository', {
        'document-repository': '/tmp/custom/doc-repo-mcp.mjs',
      }),
    ).toBe('/tmp/custom/doc-repo-mcp.mjs')

    // Transport E enforces completion !== validation pass and settled ACP foreground state
    const baseReq = {
      agentId: 'AGENT-ARCHITECTURE-REVIEWER',
      protocol: 'acp-v2' as const,
      sessionMode: 'persistent' as const,
      workspacePolicy: 'read-only' as const,
      correlation: { runId: 'run-1', workflowId: 'wf-1', processId: 'proc-1' },
      input: { requestId: 'req-1' },
      validationGates: ['schema-compliance', 'evidence-required'],
    }
    const failedValidation = await executeAgentDelegationTransport({
      request: baseReq,
      bridge: {
        delegate: () => ({
          completed: true,
          validationPassed: false,
          agentId: baseReq.agentId,
          protocol: 'acp-v2',
          foregroundState: 'idle',
        }),
      },
    })
    expect(failedValidation.passed).toBe(false)
    expect(failedValidation.failureReason).toContain('failed validation gates')

    const unsettledAcp = await executeAgentDelegationTransport({
      request: baseReq,
      bridge: {
        delegate: () => ({
          completed: true,
          validationPassed: true,
          agentId: baseReq.agentId,
          protocol: 'acp-v2',
          foregroundState: 'requires_action',
        }),
      },
    })
    expect(unsettledAcp.passed).toBe(false)
    expect(unsettledAcp.failureReason).toContain('requires_action')

    const cleanPass = await executeAgentDelegationTransport({
      request: baseReq,
      bridge: {
        delegate: () => ({
          completed: true,
          validationPassed: true,
          agentId: baseReq.agentId,
          protocol: 'acp-v2',
          sessionId: 'acp-sess-42',
          foregroundState: 'idle',
          output: { verdict: 'approved' },
        }),
      },
    })
    expect(cleanPass.passed).toBe(true)
    expect(cleanPass.sessionId).toBe('acp-sess-42')
  })
})
