#!/usr/bin/env node
/**
 * Evidence Flow Semantic Missing-Link Domain Hook (`ef-graph-semantics`).
 *
 * Uses `spec-platform meta query --json` (never `meta check`, avoiding hook recursion)
 * to validate:
 *  - EF_PORT_NAME_MISMATCH
 *  - EF_UNWIRED_INPUT_PORT
 *  - EF_DEAD_END_OUTPUT_PORT
 *  - EF_UNRESOLVED_STORAGE_READ
 *  - EF_UNREACHABLE_FSM_STATE
 *  - EF_DEAD_END_FSM_SINK
 *  - EF_OPAQUE_EXTERNAL_GAP
 */

import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

const DEFAULT_CLI_PATH =
  '/Users/junwoobang/workflow/spec-management-platform/packages/platform-cli/dist/index.js'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--root' || k === '--schemas-dir' || k === '--profile') {
      args[k.slice(2)] = argv[i + 1]
      i++
    }
  }
  return args
}

function asStringArray(val) {
  if (!val) return []
  return Array.isArray(val) ? val.map(String) : [String(val)]
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const root = resolve(args.root ?? '.')
  const schemasDir = resolve(args['schemas-dir'] ?? resolve(root, '../schemas'))
  const profile = resolve(args.profile ?? resolve(root, '../config/profile.json'))
  const cliPath = process.env.SPEC_PLATFORM_CLI_PATH ?? DEFAULT_CLI_PATH

  const stdout = execFileSync(
    process.execPath,
    [
      cliPath,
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

  const parsed = JSON.parse(stdout)
  const records = parsed.records ?? []

  const nodes = new Map()
  const storesFsm = new Map()
  const edges = []
  const bindings = []

  for (const r of records) {
    if (r.status === 'deprecated') continue
    if (r.recipeId === 'ef-node' && r.identity) nodes.set(r.identity, r)
    else if (r.recipeId === 'ef-store-fsm' && r.identity) storesFsm.set(r.identity, r)
    else if (r.recipeId === 'ef-edge') edges.push(r)
    else if (r.recipeId === 'ef-evidence-binding') bindings.push(r)
  }

  const issues = []
  const incomingPorts = new Map()
  const outgoingPorts = new Map()

  const addPortSet = (map, nodeId, portName) => {
    let set = map.get(nodeId)
    if (!set) {
      set = new Set()
      map.set(nodeId, set)
    }
    set.add(portName)
  }

  const storeWrites = new Map()
  const storeReads = new Map()

  // 1. Validate edge port names against node/store declarations
  for (const edge of edges) {
    const d = edge.data ?? {}
    const fromNode = String(d.fromNode ?? '')
    const fromPort = String(d.fromPort ?? '')
    const toNode = String(d.toNode ?? '')
    const toPort = String(d.toPort ?? '')

    if (nodes.has(fromNode)) {
      const src = nodes.get(fromNode).data ?? {}
      const validOut = new Set([
        ...asStringArray(src.outPorts),
        ...asStringArray(src.sideEffectPorts),
      ])
      if (!validOut.has(fromPort)) {
        issues.push({
          code: 'EF_PORT_NAME_MISMATCH',
          severity: 'error',
          entityId: edge.identity ?? edge.recordKey,
          filePath: edge.filePath,
          message: `Edge ${edge.identity}: fromPort "${fromPort}" is not declared in ${fromNode}.outPorts/sideEffectPorts ([${[...validOut].join(', ')}]).`,
        })
      } else {
        addPortSet(outgoingPorts, fromNode, fromPort)
      }
    } else if (storesFsm.has(fromNode)) {
      storeReads.set(fromNode, (storeReads.get(fromNode) ?? 0) + 1)
    }

    if (nodes.has(toNode)) {
      const dst = nodes.get(toNode).data ?? {}
      const validIn = new Set([
        ...asStringArray(dst.inPorts),
        ...asStringArray(dst.sideInPorts),
      ])
      if (!validIn.has(toPort)) {
        issues.push({
          code: 'EF_PORT_NAME_MISMATCH',
          severity: 'error',
          entityId: edge.identity ?? edge.recordKey,
          filePath: edge.filePath,
          message: `Edge ${edge.identity}: toPort "${toPort}" is not declared in ${toNode}.inPorts/sideInPorts ([${[...validIn].join(', ')}]).`,
        })
      } else {
        addPortSet(incomingPorts, toNode, toPort)
      }
    } else if (storesFsm.has(toNode)) {
      storeWrites.set(toNode, (storeWrites.get(toNode) ?? 0) + 1)
    }
  }

  // 2. Check unwired input ports and dead-end output ports
  for (const [nodeId, rec] of nodes.entries()) {
    const d = rec.data ?? {}
    const nodeKind = String(d.nodeKind ?? '')
    const inDeclared = [
      ...asStringArray(d.inPorts),
      ...asStringArray(d.sideInPorts),
    ]
    const outDeclared = [
      ...asStringArray(d.outPorts),
      ...asStringArray(d.sideEffectPorts),
    ]

    if (nodeKind !== 'boundary') {
      const wiredIn = incomingPorts.get(nodeId) ?? new Set()
      for (const p of inDeclared) {
        if (!wiredIn.has(p)) {
          issues.push({
            code: 'EF_UNWIRED_INPUT_PORT',
            severity: 'error',
            entityId: nodeId,
            filePath: rec.filePath,
            message: `Node ${nodeId} input port "${p}" has no incoming ef-edge.`,
          })
        }
      }
      const wiredOut = outgoingPorts.get(nodeId) ?? new Set()
      for (const p of outDeclared) {
        if (!wiredOut.has(p)) {
          issues.push({
            code: 'EF_DEAD_END_OUTPUT_PORT',
            severity: 'error',
            entityId: nodeId,
            filePath: rec.filePath,
            message: `Node ${nodeId} output port "${p}" has no outgoing ef-edge.`,
          })
        }
      }
    }
  }

  // 3. Validate storage read/write parity & FSM register reachability
  for (const [id, rec] of storesFsm.entries()) {
    const d = rec.data ?? {}
    const kind = String(d.storeKind ?? '')
    if (kind === 'store') {
      const reads = storeReads.get(id) ?? 0
      const writes = storeWrites.get(id) ?? 0
      if (reads > 0 && writes === 0) {
        issues.push({
          code: 'EF_UNRESOLVED_STORAGE_READ',
          severity: 'error',
          entityId: id,
          filePath: rec.filePath,
          message: `Store ${id} is read without any upstream write edge.`,
        })
      }
    } else if (kind === 'register') {
      const initial = String(d.initialState ?? '')
      const states = asStringArray(d.states)
      const finals = new Set(asStringArray(d.finalStates))
      const adj = new Map()
      for (const tr of asStringArray(d.allowedTransitions)) {
        const parts = tr.split('->').map((s) => s.trim())
        if (parts.length === 2 && parts[0] && parts[1]) {
          const list = adj.get(parts[0]) ?? []
          list.push(parts[1])
          adj.set(parts[0], list)
        }
      }
      const visited = new Set()
      if (initial) {
        const queue = [initial]
        visited.add(initial)
        while (queue.length > 0) {
          const cur = queue.shift()
          for (const nxt of adj.get(cur) ?? []) {
            if (!visited.has(nxt)) {
              visited.add(nxt)
              queue.push(nxt)
            }
          }
        }
      }
      for (const st of states) {
        if (!visited.has(st)) {
          issues.push({
            code: 'EF_UNREACHABLE_FSM_STATE',
            severity: 'error',
            entityId: id,
            filePath: rec.filePath,
            message: `FSM ${id} state "${st}" is unreachable from initialState "${initial}".`,
          })
        }
        if (!finals.has(st) && (adj.get(st) ?? []).length === 0) {
          issues.push({
            code: 'EF_DEAD_END_FSM_SINK',
            severity: 'error',
            entityId: id,
            filePath: rec.filePath,
            message: `FSM ${id} non-final state "${st}" has zero outgoing transitions.`,
          })
        }
      }
    }
  }

  // 4. Validate opaque external nodes are covered by at least one active binding
  const coveredTargets = new Set()
  for (const b of bindings) {
    for (const t of asStringArray(b.data?.targetNodes)) {
      coveredTargets.add(t)
    }
  }
  for (const [nodeId, rec] of nodes.entries()) {
    if (rec.data?.nodeKind === 'extern_node' && !coveredTargets.has(nodeId)) {
      issues.push({
        code: 'EF_OPAQUE_EXTERNAL_GAP',
        severity: 'error',
        entityId: nodeId,
        filePath: rec.filePath,
        message: `External node ${nodeId} is not covered by any active ef-evidence-binding targetNodes.`,
      })
    }
  }

  const result = {
    ok: issues.length === 0,
    counts: {
      nodes: nodes.size,
      edges: edges.length,
      storesFsm: storesFsm.size,
      bindings: bindings.length,
    },
    issues,
  }
  console.log(JSON.stringify(result, null, 2))
  process.exitCode = issues.length === 0 ? 0 : 1
}

main()
