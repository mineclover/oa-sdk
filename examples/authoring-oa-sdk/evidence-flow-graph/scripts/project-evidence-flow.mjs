#!/usr/bin/env node
/**
 * Deterministic Projector: `md-meta` (`ef-node` + `ef-edge` + `ef-store-fsm` + `ef-evidence-binding`)
 * -> Flow DSL v2.2 (`.flow`) + TypeSpec-aligned `PurposeDocument` sidecar (`.purpose.json`)
 * -> Optional live verification against Rust `evidence-studio-cli diagram`.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const DEFAULT_META_CLI =
  '/Users/junwoobang/workflow/spec-management-platform/packages/platform-cli/dist/index.js'
const DEFAULT_EVIDENCE_CLI =
  '/Users/junwoobang/workflow/evidence-flow/target/debug/evidence-studio-cli'

function parseArgs(argv) {
  const args = {}
  const bools = new Set()
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (
      k === '--root' ||
      k === '--schemas-dir' ||
      k === '--profile' ||
      k === '--out-flow' ||
      k === '--out-purpose'
    ) {
      args[k.slice(2)] = argv[i + 1]
      i++
    } else if (k.startsWith('--')) {
      bools.add(k.slice(2))
    }
  }
  return { args, bools }
}

function asArray(val) {
  if (!val) return []
  return Array.isArray(val) ? val.map(String) : [String(val)]
}

function toInstanceVar(dslName) {
  return dslName.charAt(0).toLowerCase() + dslName.slice(1)
}

function main() {
  const { args, bools } = parseArgs(process.argv.slice(2))
  const root = resolve(args.root ?? '.')
  const schemasDir = resolve(args['schemas-dir'] ?? resolve(root, '../schemas'))
  const profile = resolve(args.profile ?? resolve(root, '../config/profile.json'))
  const metaCli = process.env.SPEC_PLATFORM_CLI_PATH ?? DEFAULT_META_CLI
  const efCli = process.env.EVIDENCE_STUDIO_CLI_PATH ?? DEFAULT_EVIDENCE_CLI

  const rawQuery = execFileSync(
    process.execPath,
    [
      metaCli,
      'meta',
      'query',
      '--root',
      root,
      '--schemas-dir',
      schemasDir,
      '--domain-profile',
      profile,
      '--json',
    ],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
  )
  const parsed = JSON.parse(rawQuery)
  const records = (parsed.records ?? []).filter((r) => r.status !== 'deprecated')

  const nodesById = new Map()
  const storesById = new Map()
  const edges = []
  const bindings = []

  for (const r of records) {
    if (r.recipeId === 'ef-node' && r.identity) nodesById.set(r.identity, r)
    else if (r.recipeId === 'ef-store-fsm' && r.identity) storesById.set(r.identity, r)
    else if (r.recipeId === 'ef-edge') edges.push(r)
    else if (r.recipeId === 'ef-evidence-binding') bindings.push(r)
  }

  const flowModule =
    nodesById.values().next().value?.data?.flowModule ?? 'support-ticket-routing'

  // Extract switch channel values from guards (e.g. `channel == Channel.chat`)
  const channelOrder = ['chat', 'email', 'phone']
  const discoveredChannels = new Set()
  for (const e of edges) {
    const guard = String(e.data?.guardExpr ?? '')
    const m = guard.match(/channel\s*==\s*Channel\.([A-Za-z0-9_]+)/)
    if (m?.[1]) discoveredChannels.add(m[1])
  }
  const channels = [
    ...channelOrder.filter((c) => discoveredChannels.has(c)),
    ...[...discoveredChannels].filter((c) => !channelOrder.includes(c)).sort(),
  ]
  if (channels.length === 0) channels.push('chat')

  const lines = [
    `// Projected deterministically from md-meta relationship graph (${flowModule})`,
    `module "${flowModule}";`,
    '',
    'enum Channel(open) {',
    ...channels.map((c) => `  ${c},`),
    '}',
    '',
    'enum Priority {',
    '  @default',
    '  normal,',
    '  urgent,',
    '}',
    '',
    'global priority: Priority = Priority.normal;',
    '',
  ]

  // Emit node declarations (excluding boundaries and storage nodes)
  const sortedNodes = [...nodesById.values()].sort((a, b) =>
    String(a.identity).localeCompare(String(b.identity)),
  )
  const computeNodes = sortedNodes.filter((n) => n.data?.nodeKind !== 'boundary')

  for (const n of computeNodes) {
    const d = n.data ?? {}
    const dslName = String(d.dslName)
    const inPorts = asArray(d.inPorts)
    const outPorts = asArray(d.outPorts)
    const sideEffPorts = asArray(d.sideEffectPorts)
    const ins = inPorts.map((p) => `in ${p}: Value`).join(', ')
    const outs = [
      ...outPorts.map((p) => `out ${p}: output`),
      ...sideEffPorts.map((p) => `out ${p}: side_effect`),
    ].join(', ')
    lines.push(`node ${dslName}(${ins}) -> (${outs}) {`)
    const firstIn = inPorts[0] ?? 'input'
    for (const p of [...outPorts, ...sideEffPorts]) {
      const stmt = p === 'raw' ? `${p} = ${firstIn};` : `${p} = transform(${firstIn});`
      lines.push(`  ${stmt}`)
    }
    lines.push('}', '')
  }

  const startNode = sortedNodes.find((n) => n.data?.dslName === 'START')
  const endNode = sortedNodes.find((n) => n.data?.dslName === 'END')
  const rootIns = asArray(startNode?.data?.outPorts).map((p) => `in ${p}: Origin<Ticket>`)
  rootIns.push('side_in channel: Channel')
  const rootOuts = [
    ...asArray(endNode?.data?.inPorts).map((p) => `out ${p}: output`),
    ...asArray(endNode?.data?.sideInPorts).map((p) => `out ${p}: side_effect`),
  ]

  lines.push(`flow SupportDesk(${rootIns.join(', ')}) -> (${rootOuts.join(', ')}) {`)
  for (const n of computeNodes) {
    const dslName = String(n.data?.dslName)
    lines.push(`  let ${toInstanceVar(dslName)} = instance ${dslName};`)
  }
  lines.push('')

  const mapEndpoint = (nodeId, port) => {
    const nodeRec = nodesById.get(nodeId)
    if (!nodeRec) return null
    const dslName = String(nodeRec.data?.dslName)
    if (dslName === 'START' || dslName === 'END') return `${dslName}.${port}`
    return `${toInstanceVar(dslName)}.${port}`
  }

  const unconditional = []
  const channelGroups = new Map()
  const urgentEdges = []

  for (const e of edges.sort((a, b) => String(a.identity).localeCompare(String(b.identity)))) {
    const d = e.data ?? {}
    if (d.edgeKind === 'storage_rw') continue
    const lhs = mapEndpoint(String(d.fromNode), String(d.fromPort))
    const rhs = mapEndpoint(String(d.toNode), String(d.toPort))
    if (!lhs || !rhs) continue

    const guard = String(d.guardExpr ?? '')
    const chMatch = guard.match(/channel\s*==\s*Channel\.([A-Za-z0-9_]+)/)
    if (chMatch?.[1]) {
      const list = channelGroups.get(chMatch[1]) ?? []
      list.push({ edge: d, wire: `${lhs} -> ${rhs};` })
      channelGroups.set(chMatch[1], list)
    } else if (guard.includes('Priority.urgent')) {
      urgentEdges.push({
        affinity: d.affinity,
        wire: `${lhs} -> ${rhs} when priority == Priority.urgent;`,
      })
    } else {
      unconditional.push(`${lhs} -> ${rhs};`)
    }
  }

  if (unconditional.length > 0) {
    lines.push('  edges {')
    for (const w of unconditional) lines.push(`    ${w}`)
    lines.push('  }', '')
  }

  if (channelGroups.size > 0) {
    lines.push('  switch channel {')
    for (const ch of channels) {
      const group = channelGroups.get(ch)
      if (!group?.length) continue
      const primaryMeta = group.find((g) => g.edge.affinity || g.edge.weight)
      const decoParts = []
      if (primaryMeta?.edge?.affinity) decoParts.push(`@${primaryMeta.edge.affinity}`)
      if (typeof primaryMeta?.edge?.weight === 'number') {
        decoParts.push(`@weight(${primaryMeta.edge.weight})`)
      }
      if (decoParts.length > 0) lines.push(`    ${decoParts.join(' ')}`)
      lines.push(`    Channel.${ch} => {`)
      lines.push(`      edges { ${group.map((g) => g.wire).join(' ')} }`)
      lines.push('    }')
    }
    lines.push('  }', '')
  }

  if (urgentEdges.length > 0) {
    lines.push('  edges {')
    if (urgentEdges.some((u) => u.affinity === 'emergency')) {
      lines.push('    @emergency')
    }
    for (const u of urgentEdges) lines.push(`    ${u.wire}`)
    lines.push('  }')
  }

  lines.push('}', '')
  const flowDsl = lines.join('\n')

  // Build PurposeDocument sidecar matching evidence-flow/contracts/main.tsp
  const nodeDescriptions = {}
  for (const n of sortedNodes) {
    nodeDescriptions[String(n.data?.dslName ?? n.identity)] =
      String(n.data?.roleSummary ?? n.identity)
  }
  const edgeDescriptions = {}
  for (const e of edges) {
    edgeDescriptions[String(e.identity ?? e.recordKey)] =
      String(e.data?.edgeRationale ?? `${e.data?.fromNode}.${e.data?.fromPort} -> ${e.data?.toNode}.${e.data?.toPort}`)
  }

  const purposeDoc = {
    schemaVersion: 1,
    purposeId: `${flowModule}-purpose`,
    flowDocumentId: flowModule,
    flowDocumentRevision: 1,
    semanticVersion: 'flow-semantics/1.0.0',
    revision: 1,
    narrative: {
      summary: `Relationship graph and pathway verification specification for ${flowModule}.`,
      purpose: bindings[0]?.data?.bindingKind
        ? `Projected from ${bindings.length} verified md-meta evidence bindings.`
        : 'Projected from md-meta relationship graph.',
      audience: ['operator', 'architect', 'reviewer'],
      rationale: 'Maintains computable Flow DSL and auditable md-meta node/edge traceability.',
      terms: {
        channel: 'Open control modulator selecting agent handler route',
        priority: 'Defaulted escalation gate separating normal and urgent paths',
      },
      nodeDescriptions,
      edgeDescriptions,
    },
    sourceProvenance: {
      sourceUri: String(
        sortedNodes.find((n) => n.data?.sourceDsl)?.data?.sourceDsl ??
          'specs/support-ticket-routing.flow',
      ),
      author: String(sortedNodes[0]?.data?.owner ?? 'evidence-flow/graph-ops'),
    },
  }

  if (args['out-flow']) {
    const outPath = resolve(args['out-flow'])
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, flowDsl, 'utf8')
  }
  if (args['out-purpose']) {
    const outPath = resolve(args['out-purpose'])
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(purposeDoc, null, 2) + '\n', 'utf8')
  }

  let cliVerification
  if (bools.has('verify-cli') && existsSync(efCli)) {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ef-proj-verify-'))
    try {
      const tmpFlow = join(tmpDir, `${flowModule}.flow`)
      writeFileSync(tmpFlow, flowDsl, 'utf8')
      const outJson = execFileSync(
        efCli,
        [
          'diagram',
          tmpFlow,
          '--format',
          'mermaid',
          '--view',
          'dataflow',
          '--locale',
          'ko',
          '--json',
        ],
        { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
      )
      const diag = JSON.parse(outJson)
      cliVerification = {
        cliVerified: true,
        nodeCount: diag.node_count,
        edgeCount: diag.edge_count,
        missingLinksCount: (diag.presentation?.missing_links ?? []).length,
        missingLinks: diag.presentation?.missing_links ?? [],
        diagramPreview: diag.diagram,
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  const output = {
    schemaVersion: 'ef-projection/v1',
    flowModule,
    counts: {
      nodes: nodesById.size,
      edges: edges.length,
      storesFsm: storesById.size,
      bindings: bindings.length,
    },
    flowDsl,
    purposeDocument: purposeDoc,
    ...(cliVerification ? { cliVerification } : {}),
  }

  if (bools.has('json') || !args['out-flow']) {
    console.log(JSON.stringify(output, null, 2))
  }
}

main()
