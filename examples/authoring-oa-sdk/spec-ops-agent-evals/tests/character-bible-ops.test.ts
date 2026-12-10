import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { inspectAuthoringSpecIr } from '../../../../packages/authoring-kit/src/compiler/index.js'
import {
  checkAuthoringGuideDrift,
  loadAuthoringGuideSpec,
} from '../../../../packages/authoring-kit/src/guide.js'
import { checkAuthoringTypeSpecDrift } from '../../../../packages/authoring-kit/src/tsp.js'
import {
  createSpecVaultNodeServer,
  InMemorySpecVaultStore,
  initSpecVault,
} from '../../../../packages/authoring-kit/src/vault/index.js'
import { verifyMdMetaRegistryPins } from '../src/contract-pin-verifier.js'
import { CachedCliMetaPlatformAdapter } from '../src/meta-platform-adapter.js'
import { scanWorkspaceOpenSlots } from '../src/open-slot-scanner.js'
import { loadProcedureBlueprint, validateProcedureBlueprint } from '../src/procedure-blueprint.js'
import { createProcedureDagRuntime } from '../src/procedure-dag-compiler.js'
import { inspectWorkspaceRecipes } from '../src/recipe-studio.js'

const CHARACTER_BIBLE_DIR = resolve(import.meta.dirname, '../../character-bible')
const tempRoots: string[] = []

function cloneCharacterBibleToTemp(): string {
  const tempRoot = mkdtempSync(join(tmpdir(), 'char-bible-ops-'))
  tempRoots.push(tempRoot)
  const dir = join(tempRoot, basename(CHARACTER_BIBLE_DIR))
  cpSync(CHARACTER_BIBLE_DIR, dir, {
    recursive: true,
    filter: (src) => {
      const name = basename(src)
      return name !== '.env' && !name.startsWith('.env.') && name !== '.change-manager'
    },
  })
  return dir
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

describe('Character Bible Operational Workflow (Single-File .tsp SSOT + Deferred Orphans + Cache Invalidation)', () => {
  it('verifies single-file .tsp SSOT (IR + Profile + Mermaid), author guide, blueprint, and zero baseline open slots', async () => {
    const entry = join(CHARACTER_BIBLE_DIR, 'tsp/character-bible.tsp')
    const inspected = await inspectAuthoringSpecIr({ entrypoint: entry })
    expect(inspected.ok).toBe(true)
    expect(inspected.ir.recipes.map((r) => r.id)).toEqual(['char-profile', 'char-relation'])

    const tspDrift = await checkAuthoringTypeSpecDrift({
      entrypoint: entry,
      outDir: join(CHARACTER_BIBLE_DIR, 'schemas'),
      models: ['CharacterBibleFrontmatter', 'CharacterProfile', 'CharacterRelationship'],
      emitTypesPath: join(CHARACTER_BIBLE_DIR, 'generated/types.d.ts'),
      emitGuardsDir: join(CHARACTER_BIBLE_DIR, 'generated/guards'),
      emitProfilePath: join(CHARACTER_BIBLE_DIR, 'config/profile.json'),
      emitIrPath: join(CHARACTER_BIBLE_DIR, 'generated/spec.ir.json'),
      emitMermaidPath: join(CHARACTER_BIBLE_DIR, 'generated/spec-graph.mmd'),
    })
    expect(tspDrift.ok).toBe(true)
    expect(tspDrift.checkedCount).toBe(14)

    const guideSpec = loadAuthoringGuideSpec(join(CHARACTER_BIBLE_DIR, 'config/authoring-guide.json'))
    expect(checkAuthoringGuideDrift(join(CHARACTER_BIBLE_DIR, 'docs/DOCUMENTATION-GUIDE.md'), guideSpec).ok).toBe(true)
    expect(verifyMdMetaRegistryPins(join(CHARACTER_BIBLE_DIR, 'schemas/registry.json')).valid).toBe(true)

    const catalog = inspectWorkspaceRecipes(CHARACTER_BIBLE_DIR)
    const blueprint = loadProcedureBlueprint(
      join(CHARACTER_BIBLE_DIR, 'blueprints/character-bible-procedure.procedure.json'),
    )
    expect(validateProcedureBlueprint(blueprint, catalog).valid).toBe(true)

    const baselineScan = scanWorkspaceOpenSlots({ workspaceDir: CHARACTER_BIBLE_DIR })
    expect(baselineScan.totalOpenSlots).toBe(0)
    expect(baselineScan.missingLinkReport?.passed).toBe(true)
  })

  it('defers Stage 1 orphan check for disconnected CHAR-MIRA until Stage 2 wires it, invalidates cached adapter on commit, and passes TypeSpec guards', async () => {
    const wsDir = cloneCharacterBibleToTemp()
    const adapter = new CachedCliMetaPlatformAdapter()
    const castPath = join(wsDir, 'docs', 'characters', 'act1-cast.md')
    const relPath = join(wsDir, 'docs', 'relations', 'act1-relations.md')

    // CHAR-MIRA is genuinely disconnected during Stage 1 because REL-KAEL-MIRA still points to CHAR-UNKNOWN
    appendFileSync(
      castPath,
      [
        '',
        '### CHAR-MIRA — Mira Thorne',
        '',
        '```yaml meta schema=char-profile',
        'id: CHAR-MIRA',
        'displayName: 미라 손',
        'role: mentor',
        'archetype: TBD',
        'faction: Archive Conclave',
        'status: draft',
        '```',
        '',
      ].join('\n'),
      'utf8',
    )

    appendFileSync(
      relPath,
      [
        '',
        '### REL-KAEL-MIRA — Kael & Mira Secret Debt',
        '',
        '```yaml meta schema=char-relation',
        'id: REL-KAEL-MIRA',
        'fromCharacter: CHAR-KAEL',
        'toCharacter: CHAR-UNKNOWN',
        'relationKind: mentor-student',
        'tension: medium',
        'status: draft',
        '```',
        '',
      ].join('\n'),
      'utf8',
    )

    // Warm adapter cache on wsDir before DAG starts
    const beforeScan = scanWorkspaceOpenSlots({ workspaceDir: wsDir, adapter })
    expect(beforeScan.totalOpenSlots).toBeGreaterThanOrEqual(4)

    const blueprint = loadProcedureBlueprint(
      join(wsDir, 'blueprints/character-bible-procedure.procedure.json'),
    )
    const runtime = createProcedureDagRuntime({
      adapter,
      workspaceDirs: { 'character-bible': wsDir },
      mockSlotFiller: ({ stageId, system }) => {
        expect(system).toContain('CHARACTER BIBLE DISCIPLINE')
        if (stageId === 'stage-1-characters') {
          return {
            model: 'gpt-6-luna',
            durationMs: 4,
            batchProposal: {
              stageId,
              proposals: [
                {
                  entityId: 'CHAR-MIRA',
                  frontmatterSets: [],
                  sectionSets: [
                    { path: 'archetype', value: 'Exiled Archivist' },
                    { path: 'status', value: 'active' },
                  ],
                  proseUpdates: [
                    {
                      headingOrSlotId: 'personalityMotivation',
                      content: '금서 아카이브 붕괴의 유일한 생존자로서 세라와 카엘에게 진실을 넘길 시점을 저울질합니다.',
                      mode: 'replace',
                    },
                  ],
                },
              ],
            },
          }
        }
        if (stageId === 'stage-2-relations') {
          return {
            model: 'gpt-6-luna',
            durationMs: 5,
            batchProposal: {
              stageId,
              proposals: [
                {
                  entityId: 'REL-KAEL-MIRA',
                  frontmatterSets: [],
                  sectionSets: [
                    { path: 'toCharacter', value: 'CHAR-MIRA' },
                    { path: 'status', value: 'active' },
                  ],
                  proseUpdates: [
                    {
                      headingOrSlotId: 'relationNarrative',
                      content: '카엘의 기사단 제명 사건 당시 미라가 탄원 기록을 숨겨 준 뒤 불편한 부채 관계로 얽혀 있습니다.',
                      mode: 'replace',
                    },
                  ],
                },
              ],
            },
          }
        }
        throw new Error(`Unexpected stage '${stageId}'`)
      },
    })

    const run = await runtime.startProcedureDag({
      workspace: 'character-bible',
      blueprint,
      commitToTarget: true,
    })
    expect(run.status).toBe('suspended')
    expect(run.suspendPayload?.stageId).toBe('stage-2-relations')

    const resumed = await runtime.resumeProcedureDag(run.runId, {
      approved: true,
      commitToTarget: true,
      reviewerNote: 'Approve CHAR-MIRA and REL-KAEL-MIRA',
    })
    expect(resumed.status).toBe('completed')
    expect(resumed.finalResult?.passed).toBe(true)
    expect(resumed.finalResult?.completedStageIds).toEqual([
      'stage-1-characters',
      'stage-2-relations',
    ])
    expect(resumed.finalResult?.committedFiles).toEqual([
      'docs/characters/act1-cast.md',
      'docs/relations/act1-relations.md',
    ])

    // Same CachedCliMetaPlatformAdapter must observe fresh committed files automatically (cache invalidated on commit!)
    const afterScanWithSameAdapter = scanWorkspaceOpenSlots({ workspaceDir: wsDir, adapter })
    expect(afterScanWithSameAdapter.totalOpenSlots).toBe(0)
    expect(afterScanWithSameAdapter.missingLinkReport?.passed).toBe(true)

    const transferSeals = resumed.finalResult?.transferSeals ?? {}
    expect(transferSeals['docs/characters/act1-cast.md']).toMatch(/^b3:[0-9a-f]{64}$/)
    expect(transferSeals['docs/relations/act1-relations.md']).toMatch(/^b3:[0-9a-f]{64}$/)

    const guardsMod = await import(
      `${pathToFileURL(join(CHARACTER_BIBLE_DIR, 'generated/guards/guards.js')).href}?t=${Date.now()}`
    )
    const mira = afterScanWithSameAdapter.entities.find((e) => e.entityId === 'CHAR-MIRA')!
    const rel = afterScanWithSameAdapter.entities.find((e) => e.entityId === 'REL-KAEL-MIRA')!
    expect(
      guardsMod.isCharacterProfile({
        id: mira.data.id,
        displayName: mira.data.displayName,
        role: mira.data.role,
        archetype: mira.data.archetype,
        faction: mira.data.faction,
        status: mira.data.status,
      }),
    ).toBe(true)
    expect(
      guardsMod.isCharacterRelationship({
        id: rel.data.id,
        fromCharacter: rel.data.fromCharacter,
        toCharacter: rel.data.toCharacter,
        relationKind: rel.data.relationKind,
        tension: rel.data.tension,
        status: rel.data.status,
      }),
    ).toBe(true)

    const updatedCast = readFileSync(castPath, 'utf8')
    expect(updatedCast).toContain('무너진 관문 수비대의 생존 기록을 복원해 실종된 동생의 행방을 추적하려 합니다.')
  })

  it('still fails final global Missing-Link Gate if an entity remains disconnected after all stages complete', async () => {
    const wsDir = cloneCharacterBibleToTemp()
    const castPath = join(wsDir, 'docs', 'characters', 'act1-cast.md')

    appendFileSync(
      castPath,
      [
        '',
        '### CHAR-LONER — Permanently Unwired Character',
        '',
        '```yaml meta schema=char-profile',
        'id: CHAR-LONER',
        'displayName: 고립 인물',
        'role: supporting',
        'archetype: TBD',
        'faction: None',
        'status: draft',
        '```',
        '',
      ].join('\n'),
      'utf8',
    )

    const blueprint = loadProcedureBlueprint(
      join(wsDir, 'blueprints/character-bible-procedure.procedure.json'),
    )
    const runtime = createProcedureDagRuntime({
      workspaceDirs: { 'character-bible': wsDir },
      mockSlotFiller: ({ stageId }) => {
        if (stageId === 'stage-1-characters') {
          return {
            model: 'gpt-6-luna',
            durationMs: 3,
            batchProposal: {
              stageId,
              proposals: [
                {
                  entityId: 'CHAR-LONER',
                  frontmatterSets: [],
                  sectionSets: [
                    { path: 'archetype', value: 'Wandering Hermit' },
                    { path: 'status', value: 'active' },
                  ],
                  proseUpdates: [
                    {
                      headingOrSlotId: 'personalityMotivation',
                      content: '어떤 인물 관계망에도 연결되지 않은 고립 캐릭터입니다.',
                      mode: 'replace',
                    },
                  ],
                },
              ],
            },
          }
        }
        throw new Error(`Unexpected stage '${stageId}'`)
      },
    })

    const run = await runtime.startProcedureDag({
      workspace: 'character-bible',
      blueprint,
      commitToTarget: true,
    })
    expect(run.status).toBe('suspended')

    const resumed = await runtime.resumeProcedureDag(run.runId, {
      approved: true,
      commitToTarget: true,
    })
    expect(resumed.status).toBe('completed')
    // Final global gate MUST reject commit because CHAR-LONER has inDegree=0, outDegree=0!
    expect(resumed.finalResult?.passed).toBe(false)
    expect(resumed.finalResult?.committedFiles).toEqual([])
  })

  it('commits HITL draft/<runId> at suspend and simultaneously pushes approved main commit to remote HTTP Spec Vault', async () => {
    const wsDir = cloneCharacterBibleToTemp()
    const adapter = new CachedCliMetaPlatformAdapter()
    const castPath = join(wsDir, 'docs', 'characters', 'act1-cast.md')
    const relPath = join(wsDir, 'docs', 'relations', 'act1-relations.md')

    const remoteStore = new InMemorySpecVaultStore()
    const server = await createSpecVaultNodeServer(remoteStore)
    const vault = await initSpecVault({ workspaceDir: wsDir })

    try {
      await vault.addRemote({
        name: 'origin',
        kind: 'http',
        endpoint: server.url,
        syncMode: 'push-on-commit',
      })
      const baseCommit = await vault.commitWorkspace({
        message: 'Baseline before DAG run',
        tspEntrypoint: 'tsp/character-bible.tsp',
        createdAt: '2026-12-10T06:00:00.000Z',
      })
      expect(baseCommit.remoteOutcomes[0]?.status).toBe('synced')

      appendFileSync(
        castPath,
        [
          '',
          '### CHAR-MIRA — Mira Thorne',
          '',
          '```yaml meta schema=char-profile',
          'id: CHAR-MIRA',
          'displayName: 미라 손',
          'role: mentor',
          'archetype: TBD',
          'faction: Archive Conclave',
          'status: draft',
          '```',
          '',
        ].join('\n'),
        'utf8',
      )

      appendFileSync(
        relPath,
        [
          '',
          '### REL-KAEL-MIRA — Kael & Mira Secret Debt',
          '',
          '```yaml meta schema=char-relation',
          'id: REL-KAEL-MIRA',
          'fromCharacter: CHAR-KAEL',
          'toCharacter: CHAR-UNKNOWN',
          'relationKind: mentor-student',
          'tension: medium',
          'status: draft',
          '```',
          '',
        ].join('\n'),
        'utf8',
      )

      const blueprint = loadProcedureBlueprint(
        join(wsDir, 'blueprints/character-bible-procedure.procedure.json'),
      )
      const runtime = createProcedureDagRuntime({
        adapter,
        vault,
        vaultBranch: 'main',
        vaultTspEntrypoint: 'tsp/character-bible.tsp',
        workspaceDirs: { 'character-bible': wsDir },
        mockSlotFiller: ({ stageId }) => {
          if (stageId === 'stage-1-characters') {
            return {
              model: 'gpt-6-luna',
              durationMs: 4,
              batchProposal: {
                stageId,
                proposals: [
                  {
                    entityId: 'CHAR-MIRA',
                    frontmatterSets: [],
                    sectionSets: [
                      { path: 'archetype', value: 'Exiled Archivist' },
                      { path: 'status', value: 'active' },
                    ],
                    proseUpdates: [
                      {
                        headingOrSlotId: 'personalityMotivation',
                        content: '금서 아카이브 붕괴의 유일한 생존자입니다.',
                        mode: 'replace',
                      },
                    ],
                  },
                ],
              },
            }
          }
          return {
            model: 'gpt-6-luna',
            durationMs: 4,
            batchProposal: {
              stageId,
              proposals: [
                {
                  entityId: 'REL-KAEL-MIRA',
                  frontmatterSets: [],
                  sectionSets: [
                    { path: 'toCharacter', value: 'CHAR-MIRA' },
                    { path: 'status', value: 'active' },
                  ],
                  proseUpdates: [
                    {
                      headingOrSlotId: 'relationNarrative',
                      content: '미라는 카엘의 옛 부채를 쥐고 있습니다.',
                      mode: 'replace',
                    },
                  ],
                },
              ],
            },
          }
        },
      })

      const suspended = await runtime.startProcedureDag({
        workspace: 'character-bible',
        blueprint,
        commitToTarget: true,
      })
      expect(suspended.status).toBe('suspended')
      expect(suspended.vaultDraftBranch).toBe(`draft/${suspended.runId}`)
      expect(suspended.vaultDraftCommitId).toMatch(/^b3:[0-9a-f]{64}$/)

      const remoteDraftRef = await remoteStore.getRef(`heads/draft/${suspended.runId}`)
      expect(remoteDraftRef?.commitId).toBe(suspended.vaultDraftCommitId)

      const completed = await runtime.resumeProcedureDag(suspended.runId, {
        approved: true,
        commitToTarget: true,
        reviewerNote: 'Approve & sync to HTTP vault',
      })
      expect(completed.status).toBe('completed')
      expect(completed.finalResult?.passed).toBe(true)
      expect(completed.finalResult?.vaultBranch).toBe('main')
      expect(completed.finalResult?.vaultCommitId).toMatch(/^b3:[0-9a-f]{64}$/)
      expect(completed.finalResult?.vaultRemoteSync?.[0]?.status).toBe('synced')

      const remoteMainRef = await remoteStore.getRef('heads/main')
      expect(remoteMainRef?.commitId).toBe(completed.finalResult?.vaultCommitId)

      const integrity = await vault.verifyIntegrity()
      expect(integrity.ok).toBe(true)
    } finally {
      await vault.close()
      await server.close()
    }
  })
})
