import type { AuthoringSpecIr } from '../compiler/ir.js'
import type { Blake3Seal, RapidHashV3 } from './types.js'
import type { VaultCommitRecord, VaultFileKind } from './types.js'

export const VAULT_SEMANTIC_GRAPH_FORMAT = 'spec-vault-graph-projection/v1' as const

export type VaultGraphNodeKind =
  | 'commit'
  | 'file'
  | 'section'
  | 'model'
  | 'recipe'
  | 'field'
  | 'prose-slot'

export type VaultGraphEdgeKind =
  | 'parent-commit'
  | 'contains-file'
  | 'contains-section'
  | 'defines-model'
  | 'defines-recipe'
  | 'uses-frontmatter'
  | 'uses-section-model'
  | 'has-field'
  | 'has-prose-slot'
  | 'ir-relation'
  | 'section-ref'

export interface VaultGraphNode {
  readonly id: string
  readonly kind: VaultGraphNodeKind
  readonly label: string
  readonly digest?: Blake3Seal | RapidHashV3 | undefined
  readonly filePath?: string | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

export interface VaultGraphEdge {
  readonly id: string
  readonly kind: VaultGraphEdgeKind
  readonly from: string
  readonly to: string
  readonly label?: string | undefined
  readonly required?: boolean | undefined
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

export interface VaultSemanticGraphProjection {
  readonly format: typeof VAULT_SEMANTIC_GRAPH_FORMAT
  readonly commitId: Blake3Seal
  readonly branch: string
  readonly irDigest: Blake3Seal | null
  readonly nodes: readonly VaultGraphNode[]
  readonly edges: readonly VaultGraphEdge[]
}

export interface VaultImpactNode {
  readonly id: string
  readonly kind: VaultGraphNodeKind
  readonly label: string
  readonly distance: number
  readonly filePath?: string | undefined
  readonly viaEdges: readonly VaultGraphEdgeKind[]
}

export interface VaultImpactReport {
  readonly targetNodeId: string
  readonly targetExists: boolean
  readonly impactedNodes: readonly VaultImpactNode[]
  readonly impactedFiles: readonly string[]
  readonly impactedRecipes: readonly string[]
  readonly impactedModels: readonly string[]
  readonly impactedSections: readonly string[]
  readonly cycles: readonly (readonly string[])[]
}

/**
 * Minimal duck-typed interface matching `bun-graph-db`'s `HeadlessGraphDb`
 * without introducing any direct runtime dependency into `@oa-sdk/authoring-kit`.
 */
export interface GraphDbProjectionTarget {
  readonly database: {
    query<TRow = unknown>(sql: string): {
      get(...params: unknown[]): TRow | null | undefined
    }
    run(sql: string, params?: readonly unknown[]): unknown
  }
  getTable(idOrIdentifier: string): Promise<{ readonly id: string; readonly identifier: string } | null>
  createTable(input: {
    readonly identifier: string
    readonly description?: string | undefined
  }): Promise<{ readonly table: { readonly id: string; readonly identifier: string } }>
  createNode(input: {
    readonly tableId: string
    readonly content: string
    readonly title?: string | undefined
    readonly description?: string | undefined
    readonly metadata?: Record<string, unknown> | undefined
  }): Promise<{ readonly node: { readonly id: string } }>
  createRelation(input: {
    readonly tableId: string
    readonly sourceNodeId: string
    readonly targetNodeId: string
    readonly relationTypeId: string
    readonly properties?: Record<string, unknown> | null | undefined
  }): Promise<unknown>
}

export interface GraphDbSyncResult {
  readonly tableId: string
  readonly tableIdentifier: string
  readonly nodeIdByKey: Readonly<Record<string, string>>
  readonly createdNodes: number
  readonly createdRelations: number
}

function matchesSimpleGlobPattern(filePath: string, pattern: string): boolean {
  const fileName = filePath.split('/').pop() ?? filePath
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  if (!escaped) return false
  const regex = new RegExp(`^${escaped}$`, 'i')
  return regex.test(fileName) || regex.test(filePath)
}

function extractSchemaTagFromMarkdown(markdown: string): string | undefined {
  const match = /```yaml\s+meta[^\n]*schema=([A-Za-z0-9_-]+)/i.exec(markdown)
  return match?.[1]
}

export interface ProjectVaultToSemanticGraphInput {
  readonly commit: VaultCommitRecord
  readonly ir?: AuthoringSpecIr | null | undefined
  readonly extraCommits?: readonly VaultCommitRecord[] | undefined
  readonly fileContents?: Readonly<Record<string, string>> | undefined
}

/**
 * Projects a Vault commit (files + RapidHash V3 Markdown sections) and its
 * compiled TypeSpec IR (`authoring-tsp-ir/v1`) into a unified Semantic Graph.
 */
export function projectVaultToSemanticGraph(
  input: ProjectVaultToSemanticGraphInput,
): VaultSemanticGraphProjection {
  const nodeMap = new Map<string, VaultGraphNode>()
  const edgeMap = new Map<string, VaultGraphEdge>()

  const addNode = (node: VaultGraphNode) => {
    if (!nodeMap.has(node.id)) {
      nodeMap.set(node.id, node)
    }
  }

  const addEdge = (
    kind: VaultGraphEdgeKind,
    from: string,
    to: string,
    extra?: {
      readonly label?: string | undefined
      readonly required?: boolean | undefined
      readonly metadata?: Readonly<Record<string, unknown>> | undefined
    },
  ) => {
    if (from === to) return
    const key = `${kind}|${from}|${to}`
    if (!edgeMap.has(key)) {
      edgeMap.set(key, {
        id: key,
        kind,
        from,
        to,
        ...(extra?.label !== undefined ? { label: extra.label } : {}),
        ...(extra?.required !== undefined ? { required: extra.required } : {}),
        ...(extra?.metadata !== undefined ? { metadata: extra.metadata } : {}),
      })
    }
  }

  const allCommits = [input.commit, ...(input.extraCommits ?? [])]
  for (const commit of allCommits) {
    const commitNodeId = `commit:${commit.commitId}`
    addNode({
      id: commitNodeId,
      kind: 'commit',
      label: `${commit.branch}@${commit.commitId.slice(0, 12)}`,
      digest: commit.commitId,
      metadata: {
        branch: commit.branch,
        message: commit.message,
        createdAt: commit.createdAt,
        author: commit.provenance.author,
        source: commit.provenance.source,
        runId: commit.provenance.runId ?? null,
        langfuseTraceId: commit.provenance.langfuseTraceId ?? null,
      },
    })
    for (const parentId of commit.parents) {
      addEdge('parent-commit', commitNodeId, `commit:${parentId}`)
    }
  }

  const primaryCommitId = `commit:${input.commit.commitId}`
  for (const file of input.commit.files) {
    const fileNodeId = `file:${file.path}`
    addNode({
      id: fileNodeId,
      kind: 'file',
      label: file.path,
      digest: file.digest,
      filePath: file.path,
      metadata: {
        fileKind: file.kind satisfies VaultFileKind,
        size: file.size,
        docSeal: file.docSeal ?? null,
      },
    })
    addEdge('contains-file', primaryCommitId, fileNodeId)

    if (file.sections) {
      for (const sec of file.sections) {
        const secNodeId = `section:${file.path}#${sec.id}`
        addNode({
          id: secNodeId,
          kind: 'section',
          label: `${file.path} > ${sec.title}`,
          digest: sec.hash,
          filePath: file.path,
          metadata: {
            sectionId: sec.id,
            title: sec.title,
            level: sec.level,
            startLine: sec.startLine,
            endLine: sec.endLine,
            byteLength: sec.byteLength,
          },
        })
        addEdge('contains-section', fileNodeId, secNodeId)
      }
    }
  }

  const ir = input.ir ?? null
  if (ir) {
    const tspFiles = input.commit.files.filter((f) => f.kind === 'tsp')
    const primaryTspFile = tspFiles[0] ? `file:${tspFiles[0].path}` : null

    for (const model of ir.models) {
      const modelNodeId = `model:${model.name}`
      addNode({
        id: modelNodeId,
        kind: 'model',
        label: model.name,
        digest: ir.irDigest,
        ...(model.location?.filePath ? { filePath: model.location.filePath } : {}),
        metadata: {
          description: model.description ?? null,
          fieldCount: model.fields.length,
        },
      })
      if (primaryTspFile) {
        addEdge('defines-model', primaryTspFile, modelNodeId)
      }

      for (const field of model.fields) {
        const fieldNodeId = `field:${model.name}.${field.name}`
        addNode({
          id: fieldNodeId,
          kind: 'field',
          label: `${model.name}.${field.name}: ${field.valueType}`,
          metadata: {
            modelName: model.name,
            fieldName: field.name,
            required: field.required,
            valueType: field.valueType,
            role: field.semantic?.role ?? 'none',
          },
        })
        addEdge('has-field', modelNodeId, fieldNodeId, { required: field.required })
      }
    }

    for (const recipe of ir.recipes) {
      const recipeNodeId = `recipe:${recipe.id}`
      addNode({
        id: recipeNodeId,
        kind: 'recipe',
        label: `${recipe.id} (${recipe.name})`,
        digest: ir.irDigest,
        metadata: {
          recipeId: recipe.id,
          version: recipe.version,
          graphRole: recipe.graphRole,
          sectionModel: recipe.sectionModel,
          frontmatterModel: recipe.frontmatterModel ?? null,
          filePatterns: recipe.filePatterns ?? [],
        },
      })

      if (primaryTspFile) {
        addEdge('defines-recipe', primaryTspFile, recipeNodeId)
      }
      if (recipe.frontmatterModel) {
        addEdge('uses-frontmatter', recipeNodeId, `model:${recipe.frontmatterModel}`)
      }
      addEdge('uses-section-model', recipeNodeId, `model:${recipe.sectionModel}`)

      for (const slot of recipe.proseSlots) {
        const slotNodeId = `prose:${recipe.id}#${slot.id}`
        addNode({
          id: slotNodeId,
          kind: 'prose-slot',
          label: `${recipe.id}#${slot.id}`,
          metadata: {
            format: slot.format,
            required: slot.required,
            writable: slot.writable,
          },
        })
        addEdge('has-prose-slot', recipeNodeId, slotNodeId, { required: slot.required })
      }

      // Connect matching Markdown files and sections to their driving recipe
      const patterns = recipe.filePatterns ?? []
      for (const file of input.commit.files) {
        if (file.kind !== 'markdown') continue
        const fileText = input.fileContents?.[file.path]
        const docSchemaId = fileText ? extractSchemaTagFromMarkdown(fileText) : undefined
        const matchesByPattern = patterns.some((pat) =>
          matchesSimpleGlobPattern(file.path, pat),
        )
        const matchesByContent = docSchemaId === recipe.id
        if (matchesByPattern || matchesByContent) {
          const fileNodeId = `file:${file.path}`
          addEdge('defines-recipe', fileNodeId, recipeNodeId, {
            label: matchesByContent ? 'yaml-meta-schema' : 'file-pattern',
          })
          for (const sec of file.sections ?? []) {
            if (sec.level >= 2 || matchesByContent) {
              addEdge('section-ref', `section:${file.path}#${sec.id}`, recipeNodeId)
            }
          }
        }
      }
    }

    for (const rel of ir.relations) {
      const fromRecipeNodeId = `recipe:${rel.fromRecipeId}`
      const fieldNodeId = `field:${rel.fromModel}.${rel.fieldPath}`
      for (const targetRecipeId of rel.targetRecipeIds) {
        const targetNodeId = `recipe:${targetRecipeId}`
        addEdge('ir-relation', fromRecipeNodeId, targetNodeId, {
          label: `${rel.fromModel}.${rel.fieldPath}`,
          required: rel.required,
        })
        if (nodeMap.has(fieldNodeId)) {
          addEdge('ir-relation', fieldNodeId, targetNodeId, {
            label: rel.refKind,
            required: rel.required,
          })
        }
      }
    }
  }

  return {
    format: VAULT_SEMANTIC_GRAPH_FORMAT,
    commitId: input.commit.commitId,
    branch: input.commit.branch,
    irDigest: ir?.irDigest ?? input.commit.irDigest ?? null,
    nodes: Array.from(nodeMap.values()).sort((a, b) => a.id.localeCompare(b.id)),
    edges: Array.from(edgeMap.values()).sort((a, b) => a.id.localeCompare(b.id)),
  }
}

/**
 * Performs reverse dependency BFS from `targetNodeId` (walking incoming dependency
 * edges) plus Tarjan Strongly Connected Component (SCC) cycle detection.
 */
export function analyzeVaultImpact(
  projection: VaultSemanticGraphProjection,
  targetNodeId: string,
): VaultImpactReport {
  const nodeMap = new Map(projection.nodes.map((n) => [n.id, n]))
  const targetExists = nodeMap.has(targetNodeId)

  // Reverse adjacency: node -> incoming edges `{ from, kind }`
  const reverseAdj = new Map<string, Array<{ from: string; kind: VaultGraphEdgeKind }>>()
  const forwardAdj = new Map<string, string[]>()
  for (const node of projection.nodes) {
    reverseAdj.set(node.id, [])
    forwardAdj.set(node.id, [])
  }
  for (const edge of projection.edges) {
    // Exclude structural `contains-file` / `contains-section` when walking backwards to avoid conflating sibling commit snapshots with schema dependencies
    if (edge.kind !== 'parent-commit') {
      const rev = reverseAdj.get(edge.to)
      if (rev) rev.push({ from: edge.from, kind: edge.kind })
    }
    const fwd = forwardAdj.get(edge.from)
    if (fwd) fwd.push(edge.to)
  }

  const visitedDist = new Map<string, number>()
  const edgeKindsUsed = new Map<string, Set<VaultGraphEdgeKind>>()
  const queue: string[] = []

  if (targetExists) {
    visitedDist.set(targetNodeId, 0)
    queue.push(targetNodeId)
  }

  while (queue.length > 0) {
    const current = queue.shift()!
    const currentDist = visitedDist.get(current)!
    for (const incoming of reverseAdj.get(current) ?? []) {
      if (!visitedDist.has(incoming.from)) {
        visitedDist.set(incoming.from, currentDist + 1)
        edgeKindsUsed.set(incoming.from, new Set([incoming.kind]))
        queue.push(incoming.from)
      } else {
        const set = edgeKindsUsed.get(incoming.from)
        if (set) set.add(incoming.kind)
      }
    }
  }

  const impactedNodes: VaultImpactNode[] = []
  const impactedFiles = new Set<string>()
  const impactedRecipes = new Set<string>()
  const impactedModels = new Set<string>()
  const impactedSections = new Set<string>()

  for (const [id, distance] of visitedDist) {
    if (id === targetNodeId) continue
    const node = nodeMap.get(id)
    if (!node) continue
    impactedNodes.push({
      id,
      kind: node.kind,
      label: node.label,
      distance,
      ...(node.filePath !== undefined ? { filePath: node.filePath } : {}),
      viaEdges: Array.from(edgeKindsUsed.get(id) ?? []),
    })
    if (node.kind === 'file') impactedFiles.add(node.label)
    if (node.kind === 'recipe') impactedRecipes.add(id.slice('recipe:'.length))
    if (node.kind === 'model') impactedModels.add(id.slice('model:'.length))
    if (node.kind === 'section') {
      impactedSections.add(id)
      if (node.filePath) impactedFiles.add(node.filePath)
    }
  }

  impactedNodes.sort((a, b) =>
    a.distance !== b.distance ? a.distance - b.distance : a.id.localeCompare(b.id),
  )

  // Tarjan's SCC for cycle detection
  let nextIndex = 0
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const cycles: string[][] = []

  const strongConnect = (v: string) => {
    indices.set(v, nextIndex)
    lowlink.set(v, nextIndex)
    nextIndex += 1
    stack.push(v)
    onStack.add(v)

    for (const w of forwardAdj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w)
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!))
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component: string[] = []
      let w = ''
      do {
        w = stack.pop()!
        onStack.delete(w)
        component.push(w)
      } while (w !== v)
      if (component.length > 1) {
        cycles.push(component.sort())
      }
    }
  }

  for (const node of projection.nodes) {
    if (!indices.has(node.id)) {
      strongConnect(node.id)
    }
  }

  return {
    targetNodeId,
    targetExists,
    impactedNodes,
    impactedFiles: Array.from(impactedFiles).sort(),
    impactedRecipes: Array.from(impactedRecipes).sort(),
    impactedModels: Array.from(impactedModels).sort(),
    impactedSections: Array.from(impactedSections).sort(),
    cycles,
  }
}

/**
 * Synchronizes a `VaultSemanticGraphProjection` into a `bun-graph-db` `HeadlessGraphDb`
 * instance (creating/reusing the table, relation types, nodes, and internal relations).
 */
export async function syncVaultProjectionToGraphDb(
  graphDb: GraphDbProjectionTarget,
  projection: VaultSemanticGraphProjection,
  options?: { readonly tableIdentifier?: string | undefined },
): Promise<GraphDbSyncResult> {
  const tableIdentifier = options?.tableIdentifier ?? 'spec_vault_graph'
  let table = await graphDb.getTable(tableIdentifier)
  if (!table) {
    const created = await graphDb.createTable({
      identifier: tableIdentifier,
      description: 'Spec Vault Semantic Graph Projection (commits, files, sections, TypeSpec IR)',
    })
    table = created.table
  }

  const nodeIdByKey: Record<string, string> = {}
  let createdNodes = 0
  let createdRelations = 0

  for (const node of projection.nodes) {
    const existing = graphDb.database
      .query<{ id: string | number }>(
        'SELECT id FROM nodes WHERE table_id = ? AND content = ? LIMIT 1',
      )
      .get(Number(table.id), node.id)

    if (existing) {
      nodeIdByKey[node.id] = String(existing.id)
      continue
    }

    const res = await graphDb.createNode({
      tableId: table.id,
      content: node.id,
      title: node.label,
      description: `${node.kind}: ${node.label}`,
      metadata: {
        kind: node.kind,
        ...(node.digest ? { digest: node.digest } : {}),
        ...(node.filePath ? { filePath: node.filePath } : {}),
        ...(node.metadata ?? {}),
      },
    })
    nodeIdByKey[node.id] = res.node.id
    createdNodes += 1
  }

  const relationTypeIdByKind = new Map<string, string>()
  const ensureRelationType = (kind: string): string => {
    const cached = relationTypeIdByKind.get(kind)
    if (cached) return cached
    const row = graphDb.database
      .query<{ id: string | number }>('SELECT id FROM relation_types WHERE identifier = ? LIMIT 1')
      .get(kind)
    if (row) {
      const id = String(row.id)
      relationTypeIdByKind.set(kind, id)
      return id
    }
    const now = new Date().toISOString()
    graphDb.database.run(
      'INSERT INTO relation_types (identifier, description, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      [kind, `Spec Vault edge kind '${kind}'`, 'spec-vault', now, now],
    )
    const inserted = graphDb.database
      .query<{ id: string | number }>('SELECT id FROM relation_types WHERE identifier = ? LIMIT 1')
      .get(kind)
    if (!inserted) {
      throw new Error(`Failed to resolve relation_type id for '${kind}'.`)
    }
    const id = String(inserted.id)
    relationTypeIdByKind.set(kind, id)
    return id
  }

  for (const edge of projection.edges) {
    const sourceNodeId = nodeIdByKey[edge.from]
    const targetNodeId = nodeIdByKey[edge.to]
    if (!sourceNodeId || !targetNodeId) continue

    const relationTypeId = ensureRelationType(edge.kind)
    const existingRel = graphDb.database
      .query<{ id: string | number }>(
        'SELECT id FROM node_relations WHERE table_id = ? AND source_node_id = ? AND target_node_id = ? AND relation_type_id = ? LIMIT 1',
      )
      .get(Number(table.id), Number(sourceNodeId), Number(targetNodeId), Number(relationTypeId))

    if (existingRel) continue

    await graphDb.createRelation({
      tableId: table.id,
      sourceNodeId,
      targetNodeId,
      relationTypeId,
      properties: {
        ...(edge.label ? { label: edge.label } : {}),
        ...(edge.required !== undefined ? { required: edge.required } : {}),
        ...(edge.metadata ?? {}),
      },
    })
    createdRelations += 1
  }

  return {
    tableId: table.id,
    tableIdentifier,
    nodeIdByKey,
    createdNodes,
    createdRelations,
  }
}
