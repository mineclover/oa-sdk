#!/usr/bin/env node
/**
 * Unified CI Operations Gate (`pnpm run ci:ops-gate`) — T-12.
 *
 * Runs all operational verification layers sequentially, prints a tabular summary,
 * and fails closed (immediate non-zero exit) on the first failed gate:
 *   A. L1 TS (`@oa-sdk/auth-gateway` + `@oa-sdk/authoring-kit`): build + tsp:check + typecheck + test
 *   B. L1 Rust (`crates/spec-vault-rs`): cargo test
 *   C. 4 Domain Workspaces (`spec-ops`, `evidence-flow-graph`, `character-bible`, `agent-catalog`):
 *      tsp inspect/check (for .tsp domains), guide check, blueprint validate (for blueprint domains),
 *      pins verify, and `spec-platform meta check --strict` (+ upstream default pins verify)
 *   D. L2 Offline Regression (`examples/authoring-oa-sdk/spec-ops-agent-evals`):
 *      typecheck + test + ops:smoke
 *   E. Repository Governance Gates: `check:docs` + `check:api-index`
 *   F. Negative Fail-Closed Self-Test (isolated temp clone, zero working-tree mutation):
 *      injects 1-byte drift/tamper across `.tsp` artifact, `DOCUMENTATION-GUIDE.md`, pinned recipe,
 *      and `md-meta` doc, asserting `ci-ops-gate.ts` itself immediately exits non-zero.
 *
 * CLI flags:
 *   --only <phases>           Comma-separated subset of: l1-ts,l1-rust,domains,l2-evals,repo,negative
 *   --domain <name>           Restrict domain phase to a single domain name
 *   --domains-root <path>     Override `examples/authoring-oa-sdk` root for domain checks
 *   --ci-portable             Self-contained GitHub Actions CI mode (omits sibling-repo gates: meta-check, upstream/vendor pins, l2-evals)
 *   --skip-negative-self-test Skip Phase F isolated 1-byte drift negative verification
 *   --keep-going              Continue running remaining gates after a failure
 *   --json                    Emit machine-readable JSON report instead of table
 */

import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const REPO_ROOT = resolve(import.meta.dirname, '..')
const SCRIPT_PATH = resolve(import.meta.dirname, 'ci-ops-gate.ts')
const OA_AUTHORING_CLI = join(REPO_ROOT, 'packages/authoring-kit/dist/cli/index.js')
const EVALS_DIR = join(REPO_ROOT, 'examples/authoring-oa-sdk/spec-ops-agent-evals')
const RUST_MANIFEST = join(REPO_ROOT, 'crates/spec-vault-rs/Cargo.toml')

type GatePhase = 'l1-ts' | 'l1-rust' | 'domains' | 'l2-evals' | 'repo' | 'negative'
type GateStatus = 'PASS' | 'FAIL' | 'SKIP'

interface GateDefinition {
  readonly id: string
  readonly phase: GatePhase
  readonly label: string
  readonly run: () => Promise<string>
}

interface GateResult {
  readonly id: string
  readonly phase: GatePhase
  readonly label: string
  readonly status: GateStatus
  readonly durationMs: number
  readonly detail: string
}

interface DomainSpec {
  readonly id: 'spec-ops' | 'evidence-flow-graph' | 'character-bible' | 'agent-catalog'
  readonly hasBlueprints: boolean
  readonly tsp?: {
    readonly entryRel: string
    readonly models: readonly string[]
  }
}

const DOMAINS: readonly DomainSpec[] = [
  {
    id: 'spec-ops',
    hasBlueprints: false,
  },
  {
    id: 'evidence-flow-graph',
    hasBlueprints: true,
  },
  {
    id: 'character-bible',
    hasBlueprints: true,
    tsp: {
      entryRel: 'tsp/character-bible.tsp',
      models: ['CharacterBibleFrontmatter', 'CharacterProfile', 'CharacterRelationship'],
    },
  },
  {
    id: 'agent-catalog',
    hasBlueprints: true,
    tsp: {
      entryRel: 'tsp/agent-catalog.tsp',
      models: [
        'AgentCatalogFrontmatter',
        'SkillSpec',
        'WorkflowContract',
        'AgentProfile',
        'ServiceExposure',
      ],
    },
  },
]

const VALID_GATE_PHASES = new Set<GatePhase>([
  'l1-ts',
  'l1-rust',
  'domains',
  'l2-evals',
  'repo',
  'negative',
])

const VALUE_FLAGS = new Set(['--only', '--domain', '--domains-root'])
const BOOLEAN_FLAGS = new Set([
  '--json',
  '--keep-going',
  '--ci-portable',
  '--skip-negative-self-test',
  '--help',
  '-h',
])

function formatCiOpsGateUsage(): string {
  return [
    'Usage: pnpm run ci:ops-gate -- [options]',
    '',
    'Options:',
    '  --only <phases>           Comma-separated subset of: l1-ts,l1-rust,domains,l2-evals,repo,negative',
    '  --domain <name>           Restrict domain phase to one domain (spec-ops, evidence-flow-graph, character-bible, agent-catalog)',
    '  --domains-root <path>     Override examples/authoring-oa-sdk root for domain checks',
    '  --ci-portable             Self-contained GitHub Actions CI mode (omits sibling-repo gates)',
    '  --skip-negative-self-test Skip Phase F isolated 1-byte drift negative verification',
    '  --keep-going              Continue running remaining gates after a failure',
    '  --json                    Emit machine-readable JSON report instead of table',
    '  -h, --help                Show this help message',
  ].join('\n')
}

function validateArgv(argv: readonly string[]): void {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--' || BOOLEAN_FLAGS.has(arg)) continue
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx)
      const val = arg.slice(eqIdx + 1)
      if (!VALUE_FLAGS.has(flag)) {
        throw new Error(`Unknown CLI flag '${flag}'. Run with --help for usage.`)
      }
      if (!val.trim()) {
        throw new Error(`CLI flag '${flag}' requires a non-empty value.`)
      }
      continue
    }
    if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1]
      if (!next || next.startsWith('-')) {
        throw new Error(`CLI flag '${arg}' requires a value.`)
      }
      i += 1
      continue
    }
    throw new Error(`Unknown CLI argument '${arg}'. Run with --help for usage.`)
  }
}

function getArgValue(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  if (idx >= 0 && idx + 1 < argv.length) {
    const next = argv[idx + 1]
    if (next && !next.startsWith('-')) {
      return next
    }
  }
  const eq = argv.find((a) => a.startsWith(`${flag}=`))
  return eq ? eq.slice(flag.length + 1) : undefined
}

function resolveSpecPlatformCliPath(): string {
  const fromEnv = process.env.SPEC_PLATFORM_CLI_PATH?.trim()
  if (fromEnv) return resolve(fromEnv)
  const platformRoot = process.env.SPEC_MANAGEMENT_PLATFORM_ROOT?.trim()
  if (platformRoot) {
    return resolve(platformRoot, 'packages/platform-cli/dist/index.js')
  }
  return resolve(REPO_ROOT, '../spec-management-platform/packages/platform-cli/dist/index.js')
}

interface ExecResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

async function execCommand(
  file: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number },
): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync(file, [...args], {
      cwd: options?.cwd ?? REPO_ROOT,
      env: options?.env ?? process.env,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: options?.timeoutMs ?? 180_000,
    })
    return { exitCode: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? String(err),
    }
  }
}

function firstErrorLine(res: ExecResult): string {
  const combined = `${res.stderr}\n${res.stdout}`.trim()
  const lines = combined
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const interesting =
    lines.find((l) => /FAIL|ERROR|DRIFT|mismatch|invalid|error:/i.test(l)) ?? lines[lines.length - 1]
  return (interesting ?? `exit=${res.exitCode}`).slice(0, 140)
}

function assertZeroExit(res: ExecResult, context: string): void {
  if (res.exitCode !== 0) {
    throw new Error(`${context} failed (exit ${res.exitCode}): ${firstErrorLine(res)}`)
  }
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '')
}

function summarizeVitestOutput(stdout: string): string {
  const clean = stripAnsi(stdout)
  const filesMatch = clean.match(/Test Files\s+(\d+\s+passed(?:\s*\(\d+\))?)/)
  const testsMatch = clean.match(/Tests\s+(\d+\s+passed(?:\s*\(\d+\))?)/)
  if (filesMatch && testsMatch) {
    return `${filesMatch[1]} / ${testsMatch[1]}`
  }
  return 'vitest OK'
}

function summarizeCargoTestOutput(stdout: string, stderr: string): string {
  const combined = `${stdout}\n${stderr}`
  let passed = 0
  let failed = 0
  for (const m of combined.matchAll(/test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed/g)) {
    passed += Number.parseInt(m[1]!, 10)
    failed += Number.parseInt(m[2]!, 10)
  }
  return `${passed} passed, ${failed} failed`
}

function flipLastSignificantByte(filePath: string): void {
  const raw = readFileSync(filePath)
  if (raw.length === 0) {
    throw new Error(`Cannot inject 1-byte drift into empty file: ${filePath}`)
  }
  const mutated = Buffer.from(raw)
  // Flip a single ASCII byte near the middle so JSON/MD structure changes by exactly 1 byte
  const idx = Math.max(0, Math.floor(mutated.length / 2))
  mutated[idx] = mutated[idx] === 0x78 ? 0x79 : 0x78 // 'x' <-> 'y'
  writeFileSync(filePath, mutated)
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

function printSummaryTable(results: readonly GateResult[], totalMs: number): void {
  const headers = ['ID', 'Phase', 'Gate', 'Status', 'Time', 'Detail']
  const rows = results.map((r) => [
    r.id,
    r.phase,
    r.label,
    r.status,
    r.status === 'SKIP' ? '-' : formatDuration(r.durationMs),
    r.detail.length > 76 ? `${r.detail.slice(0, 73)}...` : r.detail,
  ])

  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => row[i]!.length)),
  )

  const sep = `+-${widths.map((w) => '-'.repeat(w)).join('-+-')}-+`
  const fmtRow = (cols: readonly string[]) =>
    `| ${cols.map((c, i) => c.padEnd(widths[i]!)).join(' | ')} |`

  console.log('')
  console.log('=== CI OPS GATE SUMMARY ===')
  console.log(sep)
  console.log(fmtRow(headers))
  console.log(sep)
  for (const row of rows) {
    console.log(fmtRow(row))
  }
  console.log(sep)

  const passed = results.filter((r) => r.status === 'PASS').length
  const failed = results.filter((r) => r.status === 'FAIL').length
  const skipped = results.filter((r) => r.status === 'SKIP').length
  console.log(
    `Result: ${failed === 0 ? 'ALL PASS' : 'FAILED'} | PASS=${passed} FAIL=${failed} SKIP=${skipped} TOTAL=${results.length} | Wall=${formatDuration(totalMs)}`,
  )
}

function buildDomainGates(params: {
  readonly domainsRoot: string
  readonly domainFilter?: string | undefined
  readonly platformCliPath: string
  readonly ciPortable?: boolean | undefined
}): GateDefinition[] {
  const gates: GateDefinition[] = []
  const selectedDomains = params.domainFilter
    ? DOMAINS.filter((d) => d.id === params.domainFilter)
    : DOMAINS

  if (params.domainFilter && selectedDomains.length === 0) {
    throw new Error(
      `Unknown --domain '${params.domainFilter}'. Expected one of: ${DOMAINS.map((d) => d.id).join(', ')}`,
    )
  }

  for (const domain of selectedDomains) {
    const dir = join(params.domainsRoot, domain.id)

    if (domain.tsp) {
      const entry = join(dir, domain.tsp.entryRel)
      const modelsCsv = domain.tsp.models.join(',')
      gates.push({
        id: `C.${domain.id}.tsp-inspect`,
        phase: 'domains',
        label: `${domain.id}: tsp inspect`,
        run: async () => {
          const res = await execCommand(process.execPath, [
            OA_AUTHORING_CLI,
            'tsp',
            'inspect',
            '--entry',
            entry,
            '--json',
          ])
          assertZeroExit(res, `${domain.id} tsp inspect`)
          const parsed = JSON.parse(res.stdout) as {
            ok: boolean
            ir: { models: unknown[]; recipes: unknown[]; irDigest: string }
          }
          if (!parsed.ok) throw new Error(`${domain.id} tsp inspect returned ok=false`)
          return `models=${parsed.ir.models.length} recipes=${parsed.ir.recipes.length} digest=${parsed.ir.irDigest.slice(0, 14)}..`
        },
      })

      gates.push({
        id: `C.${domain.id}.tsp-check`,
        phase: 'domains',
        label: `${domain.id}: tsp check`,
        run: async () => {
          const res = await execCommand(process.execPath, [
            OA_AUTHORING_CLI,
            'tsp',
            'check',
            '--entry',
            entry,
            '--out-dir',
            join(dir, 'schemas'),
            '--models',
            modelsCsv,
            '--emit-types',
            join(dir, 'generated/types.d.ts'),
            '--emit-guards',
            join(dir, 'generated/guards'),
            '--emit-profile',
            join(dir, 'config/profile.json'),
            '--emit-ir',
            join(dir, 'generated/spec.ir.json'),
            '--emit-mermaid',
            join(dir, 'generated/spec-graph.mmd'),
            '--json',
          ])
          assertZeroExit(res, `${domain.id} tsp check`)
          const parsed = JSON.parse(res.stdout) as {
            ok: boolean
            checkedCount: number
            issues: unknown[]
          }
          if (!parsed.ok || parsed.issues.length > 0) {
            throw new Error(
              `${domain.id} tsp drift detected (${parsed.issues.length} issue(s))`,
            )
          }
          return `${parsed.checkedCount} artifacts 0 drift`
        },
      })
    }

    gates.push({
      id: `C.${domain.id}.guide-check`,
      phase: 'domains',
      label: `${domain.id}: guide check`,
      run: async () => {
        const res = await execCommand(process.execPath, [
          OA_AUTHORING_CLI,
          'guide',
          'check',
          '--spec',
          join(dir, 'config/authoring-guide.json'),
          '--file',
          join(dir, 'docs/DOCUMENTATION-GUIDE.md'),
          '--json',
        ])
        assertZeroExit(res, `${domain.id} guide check`)
        const parsed = JSON.parse(res.stdout) as {
          ok: boolean
          expectedSeal?: string
          reason?: string
        }
        if (!parsed.ok) {
          throw new Error(`${domain.id} guide drift: ${parsed.reason ?? 'mismatch'}`)
        }
        return `seal=${(parsed.expectedSeal ?? '').slice(0, 14)}..`
      },
    })

    if (domain.hasBlueprints) {
      gates.push({
        id: `C.${domain.id}.blueprint-validate`,
        phase: 'domains',
        label: `${domain.id}: blueprint validate`,
        run: async () => {
          const res = await execCommand(process.execPath, [
            OA_AUTHORING_CLI,
            'blueprint',
            'validate',
            '--dir',
            dir,
            '--json',
          ])
          assertZeroExit(res, `${domain.id} blueprint validate`)
          const parsed = JSON.parse(res.stdout) as { ok: boolean; count: number }
          if (!parsed.ok || parsed.count === 0) {
            throw new Error(`${domain.id} blueprint validation failed (count=${parsed.count})`)
          }
          return `${parsed.count} blueprint(s) valid`
        },
      })
    }

    if (!params.ciPortable) {
      gates.push({
        id: `C.${domain.id}.pins-verify`,
        phase: 'domains',
        label: `${domain.id}: pins verify`,
        run: async () => {
          const res = await execCommand(process.execPath, [
            OA_AUTHORING_CLI,
            'pins',
            'verify',
            '--registry',
            join(dir, 'schemas/registry.json'),
            '--json',
          ])
          assertZeroExit(res, `${domain.id} pins verify`)
          const parsed = JSON.parse(res.stdout) as {
            ok: boolean
            mdMetaRegistry: { checkedEntries: number }
            googleToolsPin: { verifiedFiles: number; totalFiles: number }
          }
          if (!parsed.ok) throw new Error(`${domain.id} pins verify returned ok=false`)
          return `registry=${parsed.mdMetaRegistry.checkedEntries}, googleTools=${parsed.googleToolsPin.verifiedFiles}/${parsed.googleToolsPin.totalFiles}`
        },
      })

      gates.push({
        id: `C.${domain.id}.meta-check`,
        phase: 'domains',
        label: `${domain.id}: meta check --strict`,
        run: async () => {
          if (!existsSync(params.platformCliPath)) {
            throw new Error(`spec-platform CLI missing at ${params.platformCliPath}`)
          }
          const res = await execCommand(process.execPath, [
            params.platformCliPath,
            'meta',
            'check',
            '--root',
            join(dir, 'docs'),
            '--domain-profile',
            join(dir, 'config/profile.json'),
            '--strict',
            '--json',
          ])
          assertZeroExit(res, `${domain.id} meta check --strict`)
          const parsed = JSON.parse(res.stdout) as { valid: boolean; issues?: unknown[] }
          const issueCount = parsed.issues?.length ?? 0
          if (!parsed.valid || issueCount > 0) {
            throw new Error(`${domain.id} meta check invalid (issues=${issueCount})`)
          }
          return `valid=true issues=0`
        },
      })
    }
  }

  if (!params.domainFilter && !params.ciPortable) {
    gates.push({
      id: 'C.upstream.pins-verify',
      phase: 'domains',
      label: 'upstream: pins verify',
      run: async () => {
        const res = await execCommand(process.execPath, [
          OA_AUTHORING_CLI,
          'pins',
          'verify',
          '--json',
        ])
        assertZeroExit(res, 'upstream pins verify')
        const parsed = JSON.parse(res.stdout) as {
          ok: boolean
          mdMetaRegistry: { checkedEntries: number }
          googleToolsPin: { verifiedFiles: number; totalFiles: number }
        }
        if (!parsed.ok) throw new Error('upstream pins verify returned ok=false')
        return `novel=${parsed.mdMetaRegistry.checkedEntries}, googleTools=${parsed.googleToolsPin.verifiedFiles}/${parsed.googleToolsPin.totalFiles}`
      },
    })
  }

  return gates
}

async function runNegativeTamperSelfTest(ciPortable = false): Promise<string> {
  const tempRoot = mkdtempSync(join(tmpdir(), 'ci-ops-gate-neg-'))
  try {
    interface NegativeProbe {
      readonly name: string
      readonly domain: DomainSpec['id']
      readonly expectedFailedGateId: string
      readonly portable: boolean
      readonly mutate: (domainCloneDir: string) => void
    }

    const allProbes: readonly NegativeProbe[] = [
      {
        name: '1B-tsp-drift',
        domain: 'character-bible',
        expectedFailedGateId: 'C.character-bible.tsp-check',
        portable: true,
        mutate: (dir) => {
          flipLastSignificantByte(join(dir, 'schemas/CharacterProfile.schema.json'))
        },
      },
      {
        name: '1B-guide-tamper',
        domain: 'spec-ops',
        expectedFailedGateId: 'C.spec-ops.guide-check',
        portable: true,
        mutate: (dir) => {
          flipLastSignificantByte(join(dir, 'docs/DOCUMENTATION-GUIDE.md'))
        },
      },
      {
        name: '1B-recipe-pin-tamper',
        domain: 'evidence-flow-graph',
        expectedFailedGateId: 'C.evidence-flow-graph.pins-verify',
        portable: false,
        mutate: (dir) => {
          flipLastSignificantByte(join(dir, 'schemas/ef-node.recipe.json'))
        },
      },
      {
        name: '1B-meta-ref-tamper',
        domain: 'agent-catalog',
        expectedFailedGateId: 'C.agent-catalog.meta-check',
        portable: false,
        mutate: (dir) => {
          const target = join(dir, 'docs/agents/architecture-reviewer.md')
          const orig = readFileSync(target, 'utf8')
          // Single-byte mutation turning a valid section-ref ID into a dangling ref
          const mutated = orig.replace('SKILL-DEPENDENCY-ANALYSIS', 'SKILL-DEPENDENCY-ANALYSIY')
          if (mutated === orig) {
            throw new Error('Failed to inject 1-byte section-ref tamper in agent-catalog')
          }
          writeFileSync(target, mutated, 'utf8')
        },
      },
    ]
    const probes = ciPortable ? allProbes.filter((p) => p.portable) : allProbes

    const probeSummaries: string[] = []

    for (const probe of probes) {
      const probeRoot = join(tempRoot, probe.name)
      const domainSpec = DOMAINS.find((d) => d.id === probe.domain)!
      const srcDomainDir = join(REPO_ROOT, 'examples/authoring-oa-sdk', probe.domain)
      const dstDomainDir = join(probeRoot, probe.domain)
      cpSync(srcDomainDir, dstDomainDir, {
        recursive: true,
        filter: (src) => !basename(src).startsWith('.env') && basename(src) !== '.spec-vault',
      })
      if (probe.domain === 'spec-ops') {
        cpSync(
          join(REPO_ROOT, 'examples/authoring-oa-sdk/typespec'),
          join(probeRoot, 'typespec'),
          { recursive: true },
        )
        cpSync(
          join(REPO_ROOT, 'examples/authoring-oa-sdk/README.md'),
          join(probeRoot, 'README.md'),
        )
      }

      // Re-anchor TypeSpec IR absolute entrypoint paths inside the isolated temp clone so clean baseline passes 100%
      if (domainSpec.tsp) {
        const recompileRes = await execCommand(process.execPath, [
          OA_AUTHORING_CLI,
          'tsp',
          'compile',
          '--entry',
          join(dstDomainDir, domainSpec.tsp.entryRel),
          '--out-dir',
          join(dstDomainDir, 'schemas'),
          '--models',
          domainSpec.tsp.models.join(','),
          '--emit-types',
          join(dstDomainDir, 'generated/types.d.ts'),
          '--emit-guards',
          join(dstDomainDir, 'generated/guards'),
          '--emit-profile',
          join(dstDomainDir, 'config/profile.json'),
          '--emit-ir',
          join(dstDomainDir, 'generated/spec.ir.json'),
          '--emit-mermaid',
          join(dstDomainDir, 'generated/spec-graph.mmd'),
          '--json',
        ])
        assertZeroExit(recompileRes, `negative probe '${probe.name}' baseline tsp compile`)
      }

      // 1) Confirm unmutated clone passes cleanly (proves zero false positives)
      const subArgs = [
        '--import',
        'tsx',
        SCRIPT_PATH,
        '--only',
        'domains',
        '--domain',
        probe.domain,
        '--domains-root',
        probeRoot,
        '--skip-negative-self-test',
        '--json',
        ...(ciPortable ? ['--ci-portable'] : []),
      ]
      const cleanRes = await execCommand(process.execPath, subArgs)
      if (cleanRes.exitCode !== 0) {
        throw new Error(
          `Negative probe '${probe.name}' clean baseline unexpectedly failed: ${firstErrorLine(cleanRes)}`,
        )
      }

      // 2) Inject strict 1-byte drift/tamper and assert immediate non-zero exit on exact target gate
      probe.mutate(dstDomainDir)

      const res = await execCommand(process.execPath, subArgs)

      if (res.exitCode === 0) {
        throw new Error(
          `Negative probe '${probe.name}' unexpectedly exited 0 (fail-closed violation!)`,
        )
      }

      let report: {
        ok: boolean
        failedGateId: string | null
        results: GateResult[]
      }
      try {
        report = JSON.parse(res.stdout) as {
          ok: boolean
          failedGateId: string | null
          results: GateResult[]
        }
      } catch (parseErr) {
        throw new Error(
          `Negative probe '${probe.name}' exited ${res.exitCode} without valid JSON report (${firstErrorLine(res)}): ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
        )
      }
      if (report.ok) {
        throw new Error(`Negative probe '${probe.name}' reported ok=true`)
      }
      if (report.failedGateId !== probe.expectedFailedGateId) {
        throw new Error(
          `Negative probe '${probe.name}' failed at '${report.failedGateId}', expected '${probe.expectedFailedGateId}'`,
        )
      }
      const failedIdx = report.results.findIndex((r) => r.id === probe.expectedFailedGateId)
      const trailingNotSkipped = report.results
        .slice(failedIdx + 1)
        .filter((r) => r.status !== 'SKIP')
      if (trailingNotSkipped.length > 0) {
        throw new Error(
          `Negative probe '${probe.name}' did not fail fast; gates ran after ${probe.expectedFailedGateId}`,
        )
      }
      probeSummaries.push(`${probe.name}=BLOCKED(exit=${res.exitCode})`)
    }

    return `${probes.length}/${probes.length} 1-byte drift/tamper probes blocked [${probeSummaries.join(', ')}]`
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  validateArgv(argv)
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(formatCiOpsGateUsage())
    return
  }
  const jsonMode = argv.includes('--json')
  const keepGoing = argv.includes('--keep-going')
  const ciPortable = argv.includes('--ci-portable')
  const skipNegative = argv.includes('--skip-negative-self-test')
  const domainFilter = getArgValue(argv, '--domain')
  const domainsRoot = resolve(
    getArgValue(argv, '--domains-root') ?? join(REPO_ROOT, 'examples/authoring-oa-sdk'),
  )
  const onlyRaw = getArgValue(argv, '--only')
  const defaultPhases: GatePhase[] = ciPortable
    ? ['l1-ts', 'l1-rust', 'domains', 'repo', 'negative']
    : ['l1-ts', 'l1-rust', 'domains', 'l2-evals', 'repo', 'negative']
  let selectedPhases: GatePhase[]
  if (onlyRaw !== undefined) {
    const parsed = onlyRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (parsed.length === 0) {
      throw new Error(
        `Flag '--only' requires at least one phase (${[...VALID_GATE_PHASES].join(', ')}).`,
      )
    }
    for (const p of parsed) {
      if (!VALID_GATE_PHASES.has(p as GatePhase)) {
        throw new Error(
          `Unknown phase '${p}' in --only. Expected subset of: ${[...VALID_GATE_PHASES].join(', ')}`,
        )
      }
    }
    selectedPhases = parsed as GatePhase[]
  } else {
    selectedPhases = defaultPhases
  }
  const allowedPhases = new Set<GatePhase>(selectedPhases)
  if (skipNegative) {
    allowedPhases.delete('negative')
  }

  const platformCliPath = resolveSpecPlatformCliPath()
  const allGates: GateDefinition[] = []

  // Phase A: L1 TS (`@oa-sdk/auth-gateway` + `@oa-sdk/authoring-kit`)
  if (allowedPhases.has('l1-ts')) {
    allGates.push(
      {
        id: 'A0.build',
        phase: 'l1-ts',
        label: '@oa-sdk/auth-gateway build',
        run: async () => {
          const res = await execCommand('pnpm', ['--filter', '@oa-sdk/auth-gateway', 'build'])
          assertZeroExit(res, '@oa-sdk/auth-gateway build')
          return '10 entrypoints (8 pure edge + root + node) built'
        },
      },
      {
        id: 'A0.typecheck',
        phase: 'l1-ts',
        label: '@oa-sdk/auth-gateway typecheck',
        run: async () => {
          const res = await execCommand('pnpm', ['--filter', '@oa-sdk/auth-gateway', 'typecheck'])
          assertZeroExit(res, '@oa-sdk/auth-gateway typecheck')
          return 'tsc --noEmit OK'
        },
      },
      {
        id: 'A0.test',
        phase: 'l1-ts',
        label: '@oa-sdk/auth-gateway test',
        run: async () => {
          const res = await execCommand('pnpm', ['--filter', '@oa-sdk/auth-gateway', 'test'])
          assertZeroExit(res, '@oa-sdk/auth-gateway test')
          return summarizeVitestOutput(res.stdout)
        },
      },
      {
        id: 'A1',
        phase: 'l1-ts',
        label: '@oa-sdk/authoring-kit build',
        run: async () => {
          const res = await execCommand('pnpm', ['--filter', '@oa-sdk/authoring-kit', 'build'])
          assertZeroExit(res, '@oa-sdk/authoring-kit build')
          return 'ESM + dts + vault-edge built'
        },
      },
      {
        id: 'A2',
        phase: 'l1-ts',
        label: '@oa-sdk/authoring-kit tsp:check',
        run: async () => {
          const res = await execCommand('pnpm', [
            '--filter',
            '@oa-sdk/authoring-kit',
            'run',
            'tsp:check',
          ])
          assertZeroExit(res, '@oa-sdk/authoring-kit tsp:check')
          const okLine = res.stdout
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.startsWith('[OK]'))
          return okLine ?? '0 .tsp drift'
        },
      },
      {
        id: 'A3',
        phase: 'l1-ts',
        label: '@oa-sdk/authoring-kit typecheck',
        run: async () => {
          const res = await execCommand('pnpm', [
            '--filter',
            '@oa-sdk/authoring-kit',
            'typecheck',
          ])
          assertZeroExit(res, '@oa-sdk/authoring-kit typecheck')
          return 'tsc --noEmit OK'
        },
      },
      {
        id: 'A4',
        phase: 'l1-ts',
        label: '@oa-sdk/authoring-kit test',
        run: async () => {
          const res = await execCommand('pnpm', ['--filter', '@oa-sdk/authoring-kit', 'test'])
          assertZeroExit(res, '@oa-sdk/authoring-kit test')
          return summarizeVitestOutput(res.stdout)
        },
      },
    )
  }

  // Phase B: L1 Rust (`crates/spec-vault-rs`)
  if (allowedPhases.has('l1-rust')) {
    allGates.push({
      id: 'B1',
      phase: 'l1-rust',
      label: 'spec-vault-rs cargo test',
      run: async () => {
        const res = await execCommand('cargo', ['test', '--manifest-path', RUST_MANIFEST])
        assertZeroExit(res, 'cargo test spec-vault-rs')
        return summarizeCargoTestOutput(res.stdout, res.stderr)
      },
    })
  }

  // Phase C: 4 Domain Workspaces
  if (allowedPhases.has('domains')) {
    allGates.push(
      ...buildDomainGates({
        domainsRoot,
        domainFilter,
        platformCliPath,
        ciPortable,
      }),
    )
  }

  // Phase D: L2 Offline Regression (`spec-ops-agent-evals`)
  if (allowedPhases.has('l2-evals')) {
    allGates.push(
      {
        id: 'D1',
        phase: 'l2-evals',
        label: 'spec-ops-agent-evals typecheck',
        run: async () => {
          const res = await execCommand('pnpm', ['run', 'typecheck'], { cwd: EVALS_DIR })
          assertZeroExit(res, 'spec-ops-agent-evals typecheck')
          return 'tsc --noEmit OK'
        },
      },
      {
        id: 'D2',
        phase: 'l2-evals',
        label: 'spec-ops-agent-evals test',
        run: async () => {
          const res = await execCommand('pnpm', ['run', 'test'], { cwd: EVALS_DIR })
          assertZeroExit(res, 'spec-ops-agent-evals test')
          return summarizeVitestOutput(res.stdout)
        },
      },
      {
        id: 'D3',
        phase: 'l2-evals',
        label: 'spec-ops-agent-evals ops:smoke',
        run: async () => {
          const res = await execCommand('pnpm', ['run', 'ops:smoke'], { cwd: EVALS_DIR })
          assertZeroExit(res, 'spec-ops-agent-evals ops:smoke')
          const summary = res.stdout
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.includes('OPS SMOKE SUMMARY'))
          return summary ? summary.replace(/^=+\s*|\s*=+$/g, '') : 'ops:smoke PASS'
        },
      },
    )
  }

  // Phase E: Repository Governance Gates
  if (allowedPhases.has('repo')) {
    allGates.push(
      {
        id: 'E1',
        phase: 'repo',
        label: 'pnpm run check:docs',
        run: async () => {
          const res = await execCommand('pnpm', ['run', 'check:docs'])
          assertZeroExit(res, 'pnpm run check:docs')
          const line = res.stdout
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.startsWith('Documentation OK'))
          return line ?? 'check:docs OK'
        },
      },
      {
        id: 'E2',
        phase: 'repo',
        label: 'pnpm run check:api-index',
        run: async () => {
          const res = await execCommand('pnpm', ['run', 'check:api-index'])
          assertZeroExit(res, 'pnpm run check:api-index')
          const line = res.stdout
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .pop()
          return line ?? 'check:api-index OK'
        },
      },
    )
  }

  // Phase F: Negative 1-Byte Drift/Tamper Self-Test
  if (allowedPhases.has('negative')) {
    allGates.push({
      id: 'F1',
      phase: 'negative',
      label: ciPortable
        ? 'negative 1-byte drift/tamper fail-closed (portable)'
        : 'negative 1-byte drift/tamper fail-closed',
      run: () => runNegativeTamperSelfTest(ciPortable),
    })
  }

  const wallStart = Date.now()
  const results: GateResult[] = []
  let failedGateId: string | null = null

  for (let i = 0; i < allGates.length; i += 1) {
    const gate = allGates[i]!
    if (failedGateId !== null && !keepGoing) {
      results.push({
        id: gate.id,
        phase: gate.phase,
        label: gate.label,
        status: 'SKIP',
        durationMs: 0,
        detail: `skipped after ${failedGateId} failure`,
      })
      continue
    }

    if (!jsonMode) {
      process.stdout.write(`[RUN ] ${gate.id} ${gate.label} ... `)
    }
    const t0 = Date.now()
    try {
      const detail = await gate.run()
      const durationMs = Date.now() - t0
      results.push({
        id: gate.id,
        phase: gate.phase,
        label: gate.label,
        status: 'PASS',
        durationMs,
        detail,
      })
      if (!jsonMode) {
        console.log(`PASS (${formatDuration(durationMs)}) ${detail}`)
      }
    } catch (error) {
      const durationMs = Date.now() - t0
      const detail = error instanceof Error ? error.message : String(error)
      if (failedGateId === null) failedGateId = gate.id
      results.push({
        id: gate.id,
        phase: gate.phase,
        label: gate.label,
        status: 'FAIL',
        durationMs,
        detail,
      })
      if (!jsonMode) {
        console.log(`FAIL (${formatDuration(durationMs)}) ${detail}`)
      }
    }
  }

  const totalMs = Date.now() - wallStart
  const ok = failedGateId === null

  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          ok,
          failedGateId,
          totalDurationMs: totalMs,
          counts: {
            pass: results.filter((r) => r.status === 'PASS').length,
            fail: results.filter((r) => r.status === 'FAIL').length,
            skip: results.filter((r) => r.status === 'SKIP').length,
            total: results.length,
          },
          results,
        },
        null,
        2,
      ),
    )
  } else {
    printSummaryTable(results, totalMs)
  }

  if (!ok) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err))
  process.exitCode = 1
})
