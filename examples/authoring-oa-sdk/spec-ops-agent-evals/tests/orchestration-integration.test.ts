import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_GOOGLE_TOOLS_PIN_PATH,
  DEFAULT_NOVEL_ENGINE_MD_META_DIR,
  verifyArtifactTransferSeals,
  verifyGoogleToolsVendorPin,
  verifyMdMetaRegistryPins,
} from '../src/contract-pin-verifier.js'
import {
  blake3Unkeyed,
  computeFileTransferSeal,
  diffSectionHashes,
  extractMarkdownSectionsForSealing,
  formatBlake3Seal,
  formatRapidHashV3,
  HASH_SPEC_V1_PRIMITIVES,
  rapidHashV3,
  sealMdMetaDocument,
} from '../src/hash-spec-v1.js'
import { loadProcedureBlueprint, validateProcedureBlueprint } from '../src/procedure-blueprint.js'
import { createProcedureDagRuntime } from '../src/procedure-dag-compiler.js'
import { inspectWorkspaceRecipes } from '../src/recipe-studio.js'
import { createStudioFetchHandler } from '../src/studio-server.js'
import { createSpecOpsStudioRuntime } from '../src/studio-workflows.js'
import {
  assertSafeArtifactIsolationPath,
  DEFAULT_GOOGLE_TOOLS_ROOT,
  DEFAULT_NOVEL_ENGINE_ROOT,
  executeStdioMcpTool,
  type PmDomainEngineBridge,
} from '../src/transport-executors.js'

const require = createRequire(import.meta.url)

const SRC_DIR = resolve(import.meta.dirname, '../src')
const BLUEPRINTS_DIR = resolve(import.meta.dirname, '../blueprints')
const CANDIDATE_INTEGRITY_DIST =
  '/Users/junwoobang/workflow/spec-management-platform/packages/md-meta-core/dist/authoring-candidate/candidate-integrity.js'
const CORE_DIST_ENTRY =
  '/Users/junwoobang/workflow/spec-management-platform/packages/md-meta-core/dist/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Orchestration Pipeline Integration (P0 + P1 + P2 + hash-spec/v1)', () => {
  it('Test 1: matches official C RapidHash V3 vectors, official BLAKE3 vectors, and @spec-platform/md-meta-core sealAuthoringIntegrity parity', () => {
    // Official Nicoshev/rapidhash V3 C vectors for byte pattern (i * 31 + 17) & 0xff
    const rapidExpected: readonly {
      len: number
      seed0: string
      seed1: string
    }[] = [
      { len: 0, seed0: '0338dc4be2cecdae', seed1: '66db63b3916becf4' },
      { len: 1, seed0: '46911692db77b8aa', seed1: '2ca72f456e399007' },
      { len: 3, seed0: 'f2488a5cddf8c27f', seed1: '383ec6fd57bb52d6' },
      { len: 4, seed0: '12dc2a462f4cdf7c', seed1: 'dcef29055fd9ea9c' },
      { len: 7, seed0: '409e8828d7081ebd', seed1: '34dd8c84017c14a4' },
      { len: 8, seed0: 'b66f62fb98724db6', seed1: '7aed8590793050cd' },
      { len: 16, seed0: '03e997cbdb9f8f06', seed1: '919461f60892ff95' },
      { len: 17, seed0: 'e33d679e65784fc8', seed1: 'e3742dfd8c8e326c' },
      { len: 48, seed0: 'd41e04d2bec7763c', seed1: 'affb85789fd6f8e7' },
      { len: 96, seed0: '33f3aee4e695ce85', seed1: 'f0156e17d1828d16' },
      { len: 112, seed0: '3d5220a25a2b249b', seed1: '2a3ef401693b279c' },
      { len: 113, seed0: 'a4dd38bbe2863d6e', seed1: '865cced388f7e10b' },
      { len: 224, seed0: '44740485e4e4228a', seed1: 'dbdd19b5edb4e7cd' },
      { len: 250, seed0: 'd2f23c90c8aaa92a', seed1: 'ab83b7f768255097' },
    ]
    const fullBuf = new Uint8Array(256)
    for (let i = 0; i < 256; i += 1) {
      fullBuf[i] = (i * 31 + 17) & 0xff
    }
    for (const vec of rapidExpected) {
      const slice = fullBuf.subarray(0, vec.len)
      expect(formatRapidHashV3(rapidHashV3(slice, 0n))).toBe(`rh3:${vec.seed0}`)
      expect(formatRapidHashV3(rapidHashV3(slice, 0x123456789abcdef0n))).toBe(`rh3:${vec.seed1}`)
    }

    // Official BLAKE3 test vectors for pattern (i % 251)
    const blakeExpected: readonly { len: number; hex: string }[] = [
      { len: 0, hex: 'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262' },
      { len: 3, hex: 'e1be4d7a8ab5560aa4199eea339849ba8e293d55ca0a81006726d184519e647f' },
      { len: 64, hex: '4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98' },
      { len: 1024, hex: '42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7' },
      { len: 1025, hex: 'd00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444' },
      { len: 3072, hex: 'b98cb0ff3623be03326b373de6b9095218513e64f1ee2edd2525c7ad1e5cffd2' },
    ]
    for (const vec of blakeExpected) {
      const b = new Uint8Array(vec.len)
      for (let i = 0; i < vec.len; i += 1) b[i] = i % 251
      expect(formatBlake3Seal(blake3Unkeyed(b))).toBe(`b3:${vec.hex}`)
    }

    // 100% parity with @spec-platform/md-meta-core sealAuthoringIntegrity()
    if (existsSync(CANDIDATE_INTEGRITY_DIST)) {
      const mod = require(CANDIDATE_INTEGRITY_DIST) as {
        sealAuthoringIntegrity: (
          docId: string,
          records: readonly { sectionId: string; rawTitle: string; rawBody: string }[],
          primitives: typeof HASH_SPEC_V1_PRIMITIVES,
        ) => {
          ok: boolean
          value?: {
            doc_seal: string
            sections: readonly { id: string; order: number; hash: string }[]
          }
        }
      }
      const inputs = [
        { id: 'sec_01-intro', title: 'Introduction\r\n', body: 'Line A   \r\nLine B\n\n' },
        { id: 'sec_02-kr', title: '결정 사항  ', body: '항목 1\n항목 2  ' },
      ]
      const hostRes = mod.sealAuthoringIntegrity(
        'DOC-TEST-01',
        inputs.map((s) => ({ sectionId: s.id, rawTitle: s.title, rawBody: s.body })),
        HASH_SPEC_V1_PRIMITIVES,
      )
      expect(hostRes.ok).toBe(true)
      const localRes = sealMdMetaDocument(inputs)
      expect(localRes.doc_seal).toBe(hostRes.value!.doc_seal)
      expect(localRes.sections.map((s) => s.hash)).toEqual(
        hostRes.value!.sections.map((s) => s.hash),
      )
    }

    // diffSectionHashes detects single-section edits cleanly
    const mdV1 = extractMarkdownSectionsForSealing('# Alpha\nFirst body\n\n## Beta\nSecond body\n')
    const mdV2 = extractMarkdownSectionsForSealing('# Alpha\nFirst body\n\n## Beta\nEdited body!\n')
    const seal1 = sealMdMetaDocument(mdV1)
    const seal2 = sealMdMetaDocument(mdV2)
    expect(seal1.doc_seal).not.toBe(seal2.doc_seal)
    const diff = diffSectionHashes(seal1.sections, seal2.sections)
    expect(diff.unchanged).toEqual(['sec_01-alpha'])
    expect(diff.modified).toEqual(['sec_02-beta'])
  })

  it('Test 2: enforces Zero Legacy OpenAI API, loads novel-engine-ts root profile, and verifies SHA-256 + BLAKE3 pins fail-closed', () => {
    // Ensure zero active runners call legacy provider.chat(
    for (const fileName of readdirSync(SRC_DIR)) {
      if (!fileName.endsWith('.ts')) continue
      const content = readFileSync(join(SRC_DIR, fileName), 'utf8')
      expect(content).not.toMatch(/provider\.chat\s*\(/)
      expect(content).not.toContain('/v1/chat/completions')
    }

    // Generalized profile.json loader works on novel-engine-ts root profile.json (13 recipes)
    const novelCatalog = inspectWorkspaceRecipes(DEFAULT_NOVEL_ENGINE_MD_META_DIR)
    expect(novelCatalog.entries.length).toBe(13)
    expect(Object.keys(novelCatalog.recipesById).length).toBe(13)

    // Verify novel-engine-ts md-meta registry.json (13 recipes, SHA-256 + BLAKE3 transfer seals)
    const regPath = join(DEFAULT_NOVEL_ENGINE_MD_META_DIR, 'recipes/registry.json')
    const regReport = verifyMdMetaRegistryPins(regPath)
    expect(regReport.valid).toBe(true)
    expect(regReport.checkedEntries).toBe(13)
    expect(regReport.transferSeal.startsWith('b3:')).toBe(true)
    expect(Object.keys(regReport.blake3Seals).length).toBe(13)

    // Fail-closed test on tampered registry copy
    const tmpRegDir = makeTempDir('pin-tamper-')
    cpSync(join(DEFAULT_NOVEL_ENGINE_MD_META_DIR, 'recipes'), tmpRegDir, { recursive: true })
    const tamperedRecipe = join(tmpRegDir, 'pm-work-packet.recipe.json')
    writeFileSync(tamperedRecipe, readFileSync(tamperedRecipe, 'utf8') + '\n', 'utf8')
    const failReg = verifyMdMetaRegistryPins(join(tmpRegDir, 'registry.json'))
    expect(failReg.valid).toBe(false)
    expect(failReg.mismatches.length).toBeGreaterThan(0)

    // Verify google-tools vendor pin (65840c0, 84/84 files + BLAKE3 transfer seals)
    const vendorReport = verifyGoogleToolsVendorPin(DEFAULT_GOOGLE_TOOLS_PIN_PATH)
    expect(vendorReport.valid).toBe(true)
    expect(vendorReport.shortCommit).toBe('65840c0')
    expect(vendorReport.totalFiles).toBe(84)
    expect(vendorReport.verifiedFiles).toBe(84)
    expect(vendorReport.transferSeal.startsWith('b3:')).toBe(true)

    // verifyArtifactTransferSeals passes and fails closed on 1-byte tamper
    const artifactDir = makeTempDir('b3-transfer-')
    const sampleFile = join(artifactDir, 'payload.txt')
    writeFileSync(sampleFile, 'hello blake3', 'utf8')
    const seal = computeFileTransferSeal(sampleFile)
    expect(verifyArtifactTransferSeals(artifactDir, { 'payload.txt': seal }).valid).toBe(true)
    writeFileSync(sampleFile, 'hello blake4', 'utf8')
    const failSeal = verifyArtifactTransferSeals(artifactDir, { 'payload.txt': seal })
    expect(failSeal.valid).toBe(false)
    expect(failSeal.mismatches[0]?.reason).toBe('BLAKE3 transfer seal mismatch')
  }, 30_000)

  it('Test 3: validates 3 reference blueprints and enforces CONF- collision & Zero Root Pollution guards', () => {
    const blueprintFiles = [
      'meeting-hitl-ledger.procedure.json',
      'video-projection-workbench.procedure.json',
      'novel-episode-handoff.procedure.json',
    ]
    for (const file of blueprintFiles) {
      const bp = loadProcedureBlueprint(join(BLUEPRINTS_DIR, file))
      const validation = validateProcedureBlueprint(bp)
      expect(validation.valid).toBe(true)
    }

    // CONF- collision rejection when mixing pm-* and meeting-* in one blueprint
    const base = loadProcedureBlueprint(join(BLUEPRINTS_DIR, 'meeting-hitl-ledger.procedure.json'))
    const collided = validateProcedureBlueprint({
      ...base,
      stages: [
        ...base.stages,
        {
          id: 'illegal-pm-mix',
          stageKind: 'pm-dispatch-eval',
          title: 'Illegal PM Stage',
          description: 'Mixes pm-work-packet into meeting blueprint',
          order: 99,
          dependsOn: ['ledger-init'],
          targetRecipes: ['pm-work-packet'],
          pmSpec: { domain: 'novel', inputTemplate: {} },
        },
      ],
    })
    expect(collided.valid).toBe(false)
    expect(collided.diagnostics.some((d) => d.code === 'CONF_NAMESPACE_COLLISION')).toBe(true)

    // Zero Root Pollution guard blocks repo root writes and allows temp/artifacts/runs
    expect(() => assertSafeArtifactIsolationPath(join(DEFAULT_NOVEL_ENGINE_ROOT, 'bad-ledger'))).toThrow(
      /Zero Root Pollution/,
    )
    expect(() => assertSafeArtifactIsolationPath(join(DEFAULT_GOOGLE_TOOLS_ROOT, 'bad-out'))).toThrow(
      /Zero Root Pollution/,
    )
    expect(
      assertSafeArtifactIsolationPath(join(DEFAULT_NOVEL_ENGINE_ROOT, 'artifacts/runs/run-1/ledger')),
    ).toContain('artifacts/runs/run-1/ledger')
  })

  it('Test 4: executes Transport A (pm-dispatch-eval) inside Mastra DAG with READY/HELD fail-closed semantics', async () => {
    const bp = {
      ...loadProcedureBlueprint(join(BLUEPRINTS_DIR, 'novel-episode-handoff.procedure.json')),
      stages: [loadProcedureBlueprint(join(BLUEPRINTS_DIR, 'novel-episode-handoff.procedure.json')).stages[0]!],
    }

    const mockBridge: PmDomainEngineBridge = {
      dispatchCompilePacket(_domain, input) {
        return {
          packet_id: 'PKT-UNIT-01',
          process_id: String(input.process_id),
          domain: 'novel',
        }
      },
      dispatchEvaluateReturn(_domain, packet, envelope) {
        expect(envelope.process_id).toBe(packet.process_id)
        const shouldHold = envelope.structured_payload?.forceHold === true
        return {
          conformance: shouldHold ? 'MISMATCH' : 'MATCHED',
          build_gate: { status: shouldHold ? 'HELD' : 'READY' },
        }
      },
    }

    const runtime = createProcedureDagRuntime()
    const okRun = await runtime.startProcedureDag({
      blueprint: bp,
      pmBridge: mockBridge,
      correlation: {
        runId: 'dag-pm-pass',
        workflowId: bp.id,
        processId: 'PROC-CORR-777',
      },
    })
    expect(okRun.status).toBe('completed')
    expect(okRun.finalResult?.passed).toBe(true)

    const heldRun = await runtime.startProcedureDag({
      blueprint: bp,
      pmBridge: mockBridge,
      pmProducer: (pkt) => ({
        packet_id: pkt.packet_id,
        process_id: pkt.process_id,
        structured_payload: { forceHold: true },
      }),
      correlation: {
        runId: 'dag-pm-hold',
        workflowId: bp.id,
        processId: 'PROC-CORR-778',
      },
    })
    expect(heldRun.status).toBe('completed')
    expect(heldRun.finalResult?.passed).toBe(false)
  })

  it('Test 5: runs Transport B+D meeting-hitl-ledger DAG (meeting-cli init -> HITL suspend -> sync+verify) with BLAKE3 & RapidHash V3 seals', async () => {
    const bp = loadProcedureBlueprint(join(BLUEPRINTS_DIR, 'meeting-hitl-ledger.procedure.json'))
    const runtime = createProcedureDagRuntime()

    const started = await runtime.startProcedureDag({
      blueprint: bp,
      correlation: {
        runId: 'dag-hitl-01',
        workflowId: bp.id,
        processId: 'PROC-HITL-01',
      },
    })
    expect(started.status).toBe('suspended')
    expect(started.suspendPayload?.stageId).toBe('ledger-hitl-review')

    const resumed = await runtime.resumeProcedureDag(started.runId, {
      approved: true,
      reviewerNote: 'Reviewed 05-feedback-queue.md',
    })
    expect(resumed.status).toBe('completed')
    expect(resumed.finalResult?.passed).toBe(true)
    expect(resumed.finalResult?.completedStageIds).toEqual([
      'ledger-init',
      'ledger-hitl-review',
      'ledger-mcp-status',
    ])

    const transferKeys = Object.keys(resumed.finalResult?.transferSeals ?? {})
    expect(transferKeys.length).toBeGreaterThanOrEqual(5)
    expect(
      transferKeys.every((k) => resumed.finalResult!.transferSeals[k]!.startsWith('b3:')),
    ).toBe(true)

    const mdKeys = Object.keys(resumed.finalResult?.sectionHashesByFile ?? {})
    expect(mdKeys.some((k) => k.endsWith('05-feedback-queue.md'))).toBe(true)
    for (const k of mdKeys) {
      const entry = resumed.finalResult!.sectionHashesByFile[k]!
      expect(entry.doc_seal.startsWith('b3:')).toBe(true)
      expect(entry.sections.every((s) => s.hash.startsWith('rh3:'))).toBe(true)
    }
  })

  it('Test 6: invokes isolated STDIO writing-mcp and meeting-mcp (init -> sync -> verify) cleanly', async () => {
    const modelsRes = await executeStdioMcpTool<{ ok?: boolean; models?: unknown[] }>({
      server: 'writing-mcp',
      toolName: 'writing_video_models_list',
      arguments: {},
    })
    expect(modelsRes.ok).toBe(true)
    expect(Array.isArray(modelsRes.data?.models)).toBe(true)
    expect((modelsRes.data?.models ?? []).length).toBe(8)

    const ledgerDir = makeTempDir('mcp-hitl-ledger-')
    const initRes = await executeStdioMcpTool({
      server: 'meeting-mcp',
      toolName: 'meeting_ledger_ops',
      arguments: {
        action: 'init',
        ledger_dir: ledgerDir,
        project_id: 'PROJ-TEST-MCP',
      },
    })
    expect(initRes.ok).toBe(true)

    const syncRes = await executeStdioMcpTool({
      server: 'meeting-mcp',
      toolName: 'meeting_ledger_ops',
      arguments: {
        action: 'sync',
        ledger_dir: ledgerDir,
      },
    })
    expect(syncRes.ok).toBe(true)

    if (existsSync(CORE_DIST_ENTRY)) {
      const verifyRes = await executeStdioMcpTool<{
        ok?: boolean
        report?: { diagnostics?: unknown[] }
      }>({
        server: 'meeting-mcp',
        toolName: 'meeting_ledger_ops',
        arguments: {
          action: 'verify',
          ledger_dir: ledgerDir,
          md_meta_core_entry: CORE_DIST_ENTRY,
        },
      })
      expect(verifyRes.ok).toBe(true)
      expect(verifyRes.data?.report?.diagnostics).toEqual([])
    }
  })

  it('Test 7: serves GET /api/studio/pins and loopback-guarded GET /api/studio/meeting-events/proxy', async () => {
    const handler = createStudioFetchHandler(createSpecOpsStudioRuntime())

    const pinsRes = await handler(new Request('http://127.0.0.1/api/studio/pins'))
    expect(pinsRes.status).toBe(200)
    const pinsJson = (await pinsRes.json()) as {
      valid: boolean
      mdMetaRegistry: { checkedEntries: number; transferSeal: string }
      googleToolsPin: { totalFiles: number; verifiedFiles: number; transferSeal: string }
    }
    expect(pinsJson.valid).toBe(true)
    expect(pinsJson.mdMetaRegistry.checkedEntries).toBe(13)
    expect(pinsJson.mdMetaRegistry.transferSeal.startsWith('b3:')).toBe(true)
    expect(pinsJson.googleToolsPin.totalFiles).toBe(84)
    expect(pinsJson.googleToolsPin.verifiedFiles).toBe(84)

    // Non-loopback URL must be rejected with HTTP 400
    const badProxyRes = await handler(
      new Request(
        'http://127.0.0.1/api/studio/meeting-events/proxy?dashboardUrl=http://example.com',
      ),
    )
    expect(badProxyRes.status).toBe(400)

    // Start ephemeral loopback SSE server and verify stream relay
    const sseServer = createServer((req, res) => {
      if (req.url === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        })
        res.write(`data: ${JSON.stringify({ type: 'chunk', ok: true })}\n\n`)
        res.end()
        return
      }
      res.writeHead(404).end()
    })

    await new Promise<void>((resolveListen) => sseServer.listen(0, '127.0.0.1', resolveListen))
    try {
      const addr = sseServer.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const proxyRes = await handler(
        new Request(
          `http://127.0.0.1/api/studio/meeting-events/proxy?dashboardUrl=${encodeURIComponent(
            `http://127.0.0.1:${port}`,
          )}&maxEvents=1`,
        ),
      )
      expect(proxyRes.status).toBe(200)
      const streamBody = await proxyRes.text()
      expect(streamBody).toContain('data-meeting-event')
      expect(streamBody).toContain('"type":"chunk"')
    } finally {
      await new Promise<void>((resolveClose) => sseServer.close(() => resolveClose()))
    }
  })

  it('8. Executes agent-catalog agent-delegate blueprint over ACP v2 bridge with HITL suspend/resume and fail-closed validation guard', async () => {
    const dagRuntime = createProcedureDagRuntime()

    // A. Successful delegation + validation -> suspends for HITL -> resumes to completed
    const run = await dagRuntime.startProcedureDag({
      workspace: 'agent-catalog',
      blueprintId: 'architecture-review-delegation',
      commitToTarget: false,
      agentBridge: {
        delegate: async (req) => ({
          completed: true,
          validationPassed: true,
          agentId: req.agentId,
          protocol: req.protocol,
          sessionId: 'acp-v2-sess-01',
          foregroundState: 'idle',
          output: {
            requestId: req.input.requestId,
            verdict: 'approved',
            findings: [],
            evidenceRefs: ['docs/agents/architecture-reviewer.md'],
          },
        }),
      },
    })
    expect(run.status).toBe('suspended')
    expect(run.suspendPayload?.stageId).toBe('delegate-architecture-review')
    expect(run.suspendPayload?.passed).toBe(true)

    const resumed = await dagRuntime.resumeProcedureDag(run.runId, {
      approved: true,
      reviewerNote: 'ACP v2 architecture review approved',
      commitToTarget: false,
    })
    expect(resumed.status).toBe('completed')
    expect(resumed.finalResult?.passed).toBe(true)
    expect(resumed.finalResult?.stageSummaries['delegate-architecture-review']?.finalModel).toBe(
      'acp-v2:AGENT-ARCHITECTURE-REVIEWER',
    )

    // B. Execution completed but validation failed -> fail-closed even if approved
    const badRun = await dagRuntime.startProcedureDag({
      workspace: 'agent-catalog',
      blueprintId: 'architecture-review-delegation',
      commitToTarget: false,
      agentBridge: {
        delegate: async (req) => ({
          completed: true,
          validationPassed: false,
          agentId: req.agentId,
          protocol: req.protocol,
          foregroundState: 'idle',
          validationDiagnostics: ['schema-compliance: missing evidenceRefs'],
        }),
      },
    })
    expect(badRun.status).toBe('suspended')
    expect(badRun.suspendPayload?.passed).toBe(false)
    const badResumed = await dagRuntime.resumeProcedureDag(badRun.runId, {
      approved: true,
      commitToTarget: false,
    })
    expect(badResumed.finalResult?.passed).toBe(false)
  })
})
