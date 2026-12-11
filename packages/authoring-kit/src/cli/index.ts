#!/usr/bin/env node
/**
 * `oa-authoring` CLI — standardized md-meta authoring guide renderer/sync/drift checker,
 * procedure blueprint validator, pin integrity verifier, and hash-spec/v1 sealer.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'

import { AuthoringSpecIrZodSchema as RawAuthoringSpecIrZodSchema } from '../compiler/ir.js'

const CliUtf8StringZodSchema = z.string()
const CliJsonValueZodSchema = z.unknown()
const CliAuthoringSpecIrZodSchema = z.custom<AuthoringSpecIr>(
  (value): value is AuthoringSpecIr => RawAuthoringSpecIrZodSchema.safeParse(value).success,
  { message: 'Invalid authoring-tsp-ir/v1 payload' },
)
import {
  discoverWorkspaceBlueprints,
  loadProcedureBlueprint,
  validateProcedureBlueprint,
} from '../blueprint.js'
import {
  checkAuthoringGuideDrift,
  CORE_MD_META_AUTHORING_GUIDE,
  loadAuthoringGuideSpec,
  renderAuthoringGuideMarkdown,
  renderAuthoringGuidePrompt,
  syncAuthoringGuideMarkdown,
} from '../guide.js'
import {
  computeFileTransferSeal,
  extractMarkdownSectionsForSealing,
  sealMdMetaDocument,
} from '../hash-spec-v1.js'
import {
  DEFAULT_GOOGLE_TOOLS_PIN_PATH,
  DEFAULT_NOVEL_ENGINE_MD_META_DIR,
  verifyGoogleToolsVendorPin,
  verifyMdMetaRegistryPins,
} from '../pins.js'
import {
  checkAuthoringTypeSpecDrift,
  compileAuthoringTypeSpec,
  scaffoldDomainTypeSpec,
  type TspCompileOptions,
} from '../tsp.js'
import { inspectAuthoringSpecIr, type AuthoringSpecIr } from '../compiler/index.js'
import {
  diffWorkspaceScans,
  loadScanManifest,
  saveScanManifest,
  scanWorkspace,
  verifyWorkspaceAgainstManifest,
} from '../scanner.js'
import {
  analyzeVaultImpact,
  createSpecVaultNodeServer,
  initSpecVault,
  LocalSpecVaultStore,
  openSpecVault,
  projectVaultToSemanticGraph,
  VaultRemoteKindZodSchema,
  VaultRemoteSyncModeZodSchema,
} from '../vault/index.js'
import {
  AuthSurfaceKindZodSchema,
  AuthWorkspacePolicyLevelZodSchema,
  DEFAULT_AUTH_ENV_VAR,
  extractCredentialFromEnv,
  inspectSignedAuthToken,
  issueSignedAuthToken,
  validateAuthPolicySpec,
  type AuthSurfaceKind,
  type AuthWorkspacePolicyLevel,
} from '@oa-sdk/auth-gateway/auth'
import { createAuthEngineFromCliFlags } from '@oa-sdk/auth-gateway/node'
import { createAuthenticatedFilesystem } from '../auth/filesystem.js'

function getArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1]
  }
  const eq = args.find((a) => a.startsWith(`${flag}=`))
  return eq ? eq.slice(flag.length + 1) : undefined
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag)
}

function getArgList(args: readonly string[], flag: string): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === flag && i + 1 < args.length) {
      for (const item of args[i + 1]!.split(',')) {
        const clean = item.trim()
        if (clean) out.push(clean)
      }
      i += 1
    } else if (arg.startsWith(`${flag}=`)) {
      for (const item of arg.slice(flag.length + 1).split(',')) {
        const clean = item.trim()
        if (clean) out.push(clean)
      }
    }
  }
  return out
}

function parseKeyValuePairs(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined
  const out: Record<string, string> = {}
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const eqIdx = part.indexOf('=')
    if (eqIdx <= 0 || eqIdx === part.length - 1) {
      throw new Error(`Invalid key=value pair '${part}'. Expected comma-separated Key=Value list.`)
    }
    out[part.slice(0, eqIdx).trim()] = part.slice(eqIdx + 1).trim()
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function parseTspCompileArgs(args: readonly string[]): TspCompileOptions {
  const entry = getArgValue(args, '--entry')
  const outDir = getArgValue(args, '--out-dir')
  if (!entry) {
    throw new Error('Missing required --entry <file.tsp>.')
  }
  if (!outDir) {
    throw new Error('Missing required --out-dir <dir>.')
  }
  const modelsRaw = getArgValue(args, '--models')
  const models = modelsRaw
    ? modelsRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined
  const fileNamesByModel = parseKeyValuePairs(getArgValue(args, '--file-map'))
  const schemaIdsByModel = parseKeyValuePairs(getArgValue(args, '--id-map'))
  const emitTypesPath = getArgValue(args, '--emit-types')
  const emitGuardsDir = getArgValue(args, '--emit-guards')
  const emitProfilePath = getArgValue(args, '--emit-profile')
  const emitIrPath = getArgValue(args, '--emit-ir')
  const emitMermaidPath = getArgValue(args, '--emit-mermaid')
  const typeImportSpecifier = getArgValue(args, '--type-import')
  const recipesMetaPath = getArgValue(args, '--recipes-meta')
  const emitRecipes = !hasFlag(args, '--no-recipes')
  const dryRun = hasFlag(args, '--dry-run')

  return {
    entrypoint: entry,
    outDir,
    ...(models && models.length > 0 ? { models } : {}),
    ...(fileNamesByModel ? { fileNamesByModel } : {}),
    ...(schemaIdsByModel ? { schemaIdsByModel } : {}),
    ...(emitTypesPath ? { emitTypesPath } : {}),
    ...(emitGuardsDir ? { emitGuardsDir } : {}),
    ...(emitProfilePath ? { emitProfilePath } : {}),
    ...(emitIrPath ? { emitIrPath } : {}),
    ...(emitMermaidPath ? { emitMermaidPath } : {}),
    ...(typeImportSpecifier ? { typeImportSpecifier } : {}),
    ...(recipesMetaPath ? { recipesMetaPath } : {}),
    emitRecipes,
    dryRun,
  }
}

function printHelp(): void {
  console.log(
    [
      'oa-authoring CLI (@oa-sdk/authoring-kit)',
      '',
      'Usage:',
      '  oa-authoring tsp compile  --entry <file.tsp> --out-dir <dir> [--models A,B] [--file-map A=a.json] [--id-map A=uri] [--emit-types <d.ts>] [--emit-guards <dir>] [--emit-profile <profile.json>] [--emit-ir <spec.ir.json>] [--emit-mermaid <spec.mmd>] [--recipes-meta <meta.json>] [--no-recipes] [--dry-run] [--json]',
      '  oa-authoring tsp check    --entry <file.tsp> --out-dir <dir> [--models A,B] [--file-map A=a.json] [--id-map A=uri] [--emit-types <d.ts>] [--emit-guards <dir>] [--emit-profile <profile.json>] [--emit-ir <spec.ir.json>] [--emit-mermaid <spec.mmd>] [--recipes-meta <meta.json>] [--no-recipes] [--json]',
      '  oa-authoring tsp inspect  --entry <file.tsp> [--models A,B] [--recipes-meta <meta.json>] [--mermaid] [--json]',
      '  oa-authoring tsp scaffold --domain <id> [--entity <Name>] [--relation <Name>] [--prefix <PFX>] [--out <file.tsp>] [--json]',
      '  oa-authoring guide render --spec <guide.json> [--out <file.md>] [--prompt] [--json]',
      '  oa-authoring guide check  --spec <guide.json> --file <doc.md> [--json]',
      '  oa-authoring guide sync   --spec <guide.json> --file <doc.md> [--dry-run] [--json]',
      '  oa-authoring blueprint validate (--file <bp.procedure.json> | --dir <workspaceDir>) [--json]',
      '  oa-authoring pins verify [--registry <registry.json>] [--vendor-pin <pin.json>] [--json]',
      '  oa-authoring seal --file <path> [--markdown-sections] [--json]',
      '  oa-authoring scan [--dir <dir>] [--out <manifest.json>] [--cache <cache.json>] [--no-cache] [--include <a,b>] [--exclude <a,b>] [--auth-policy <file>] [--auth-secret-env <ENV>] [--auth-env <ENV>] [--token-env <ENV>] [--json]',
      '  oa-authoring scan verify --baseline <manifest.json> [--dir <dir>] [--allow-extra] [--include <a,b>] [--exclude <a,b>] [--auth-policy <file>] [--auth-secret-env <ENV>] [--token-env <ENV>] [--json]',
      '  oa-authoring scan diff --base <a.json> [--target <b.json> | --dir <dir>] [--include <a,b>] [--exclude <a,b>] [--json]',
      '  oa-authoring vault <init|commit|status|log|diff|graph|branch|checkout|tag|promote|restore|remote|push|fetch|pull|sync|verify|gc|serve> [flags] [--json]',
      '  oa-authoring auth issue --secret-env <ENV> --sub <id> --scopes <a,b> [--surfaces <a,b>] [--tenants <a,b>] [--allow-paths <a,b>] [--deny-paths <a,b>] [--allow-tools <a,b>] [--deny-tools <a,b>] [--allow-binaries <a,b>] [--allow-agents <a,b>] [--allow-vault-keys <a,b>] [--allow-refs <a,b>] [--allow-workspaces <a,b>] [--workspace-policy <level>] [--ttl <sec>] [--kid <id>] [--iss <iss>] [--aud <aud>] [--json]',
      '  oa-authoring auth verify [--token-env <ENV>] [--secret-env <ENV>] [--auth-env <ENV>] [--policy <policy.json>] [--surface <kind>] [--scope <scope>] [--tenant <id>] [--resource <res>] [--json]',
      '  oa-authoring auth inspect [--token-env <ENV>] [--json]',
      '  oa-authoring auth check-policy --policy <policy.json> [--json]',
    ].join('\n'),
  )
}

function resolveGuideSpec(specPath?: string) {
  return specPath ? loadAuthoringGuideSpec(specPath) : CORE_MD_META_AUTHORING_GUIDE
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const jsonMode = hasFlag(argv, '--json')

  if (argv.length === 0 || hasFlag(argv, '--help') || hasFlag(argv, '-h')) {
    printHelp()
    return
  }

  const [command, subcommand, ...rest] = argv
  const args = [subcommand, ...rest].filter((v): v is string => typeof v === 'string')

  if (command === 'tsp') {
    if (subcommand === 'compile') {
      const opts = parseTspCompileArgs(args)
      const res = await compileAuthoringTypeSpec(opts)
      if (jsonMode) {
        console.log(
          JSON.stringify(
            {
              ok: res.ok,
              entrypoint: res.entrypoint,
              dryRun: res.dryRun,
              manifestTransferSeal: res.manifestTransferSeal,
              models: res.models,
              emittedFiles: res.emittedFiles.map((f) => ({
                kind: f.kind,
                filePath: f.filePath,
                bytes: f.bytes,
                sha256: f.sha256,
                transferSeal: f.transferSeal,
                ...(f.modelName ? { modelName: f.modelName } : {}),
                ...(f.recipeId ? { recipeId: f.recipeId } : {}),
              })),
            },
            null,
            2,
          ),
        )
      } else {
        console.log(
          `[TSP${res.dryRun ? ':DRY-RUN' : ''}] compiled ${res.emittedFiles.length} artifact(s) from ${res.entrypoint} seal=${res.manifestTransferSeal}`,
        )
      }
      return
    }

    if (subcommand === 'check') {
      const opts = parseTspCompileArgs(args)
      const report = await checkAuthoringTypeSpecDrift(opts)
      if (jsonMode) {
        console.log(JSON.stringify(report, null, 2))
      } else {
        console.log(
          report.ok
            ? `[OK] ${report.checkedCount} TypeSpec artifact(s) match ${report.entrypoint} (${report.manifestTransferSeal})`
            : `[DRIFT] ${report.issues.length} TypeSpec artifact(s) out of sync: ${report.issues.map((i) => `${i.filePath} (${i.reason})`).join(', ')}`,
        )
      }
      if (!report.ok) {
        process.exitCode = 1
      }
      return
    }

    if (subcommand === 'inspect') {
      const entry = getArgValue(args, '--entry')
      if (!entry) {
        throw new Error('Missing required --entry <file.tsp> for tsp inspect.')
      }
      const modelsRaw = getArgValue(args, '--models')
      const models = modelsRaw
        ? modelsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined
      const recipesMetaPath = getArgValue(args, '--recipes-meta')
      const showMermaid = hasFlag(args, '--mermaid')
      const report = await inspectAuthoringSpecIr({
        entrypoint: entry,
        ...(models && models.length > 0 ? { models } : {}),
        ...(recipesMetaPath ? { recipesMetaPath } : {}),
      })
      if (jsonMode) {
        console.log(JSON.stringify(report, null, 2))
      } else if (showMermaid) {
        console.log(report.mermaid)
      } else {
        console.log(
          `[INSPECT] valid=${report.ok} models=${report.ir.models.length} recipes=${report.ir.recipes.length} relations=${report.ir.relations.length} errors=${report.validation.errors.length} warnings=${report.validation.warnings.length} digest=${report.ir.irDigest}`,
        )
        for (const d of report.validation.diagnostics) {
          console.log(`  [${d.severity.toUpperCase()}:${d.code}] ${d.message}`)
        }
      }
      if (!report.ok) {
        process.exitCode = 1
      }
      return
    }

    if (subcommand === 'scaffold') {
      const domainId = getArgValue(args, '--domain')
      if (!domainId) {
        throw new Error('Missing required --domain <id> for tsp scaffold.')
      }
      const entityName = getArgValue(args, '--entity')
      const relationName = getArgValue(args, '--relation')
      const idPrefix = getArgValue(args, '--prefix')
      const outPath = getArgValue(args, '--out')
      const content = scaffoldDomainTypeSpec({
        domainId,
        ...(entityName ? { entityName } : {}),
        ...(relationName ? { relationName } : {}),
        ...(idPrefix ? { idPrefix } : {}),
      })
      if (outPath) {
        const absOut = resolve(outPath)
        mkdirSync(dirname(absOut), { recursive: true })
        writeFileSync(absOut, content, 'utf8')
      }
      if (jsonMode) {
        console.log(JSON.stringify({ ok: true, domainId, outPath, content }, null, 2))
      } else if (!outPath) {
        console.log(content)
      } else {
        console.log(`Scaffolded TypeSpec domain contract '${domainId}' to ${resolve(outPath)}`)
      }
      return
    }

    throw new Error(`Unknown tsp subcommand '${subcommand ?? ''}'. Expected compile|check|scaffold.`)
  }

  if (command === 'guide') {
    const spec = resolveGuideSpec(getArgValue(args, '--spec'))

    if (subcommand === 'render') {
      const asPrompt = hasFlag(args, '--prompt')
      const outPath = getArgValue(args, '--out')
      const rendered = asPrompt
        ? renderAuthoringGuidePrompt(spec, { includeRouting: true })
        : renderAuthoringGuideMarkdown(spec, { includeMarkers: false })

      if (outPath) {
        const absOut = resolve(outPath)
        mkdirSync(dirname(absOut), { recursive: true })
        writeFileSync(absOut, rendered + '\n', 'utf8')
      }
      if (jsonMode) {
        console.log(JSON.stringify({ ok: true, id: spec.id, outPath, content: rendered }, null, 2))
      } else if (!outPath) {
        console.log(rendered)
      } else {
        console.log(`Rendered authoring guide '${spec.id}' to ${resolve(outPath)}`)
      }
      return
    }

    if (subcommand === 'check') {
      const targetFile = getArgValue(args, '--file')
      if (!targetFile) {
        throw new Error('Missing required --file <doc.md> for guide check.')
      }
      const report = checkAuthoringGuideDrift(targetFile, spec)
      if (jsonMode) {
        console.log(JSON.stringify(report, null, 2))
      } else {
        console.log(
          report.ok
            ? `[OK] ${report.filePath} matches ${spec.id} (${report.expectedSeal})`
            : `[DRIFT] ${report.filePath}: ${report.reason}`,
        )
      }
      if (!report.ok) {
        process.exitCode = 1
      }
      return
    }

    if (subcommand === 'sync') {
      const targetFile = getArgValue(args, '--file')
      if (!targetFile) {
        throw new Error('Missing required --file <doc.md> for guide sync.')
      }
      const dryRun = hasFlag(args, '--dry-run')
      const res = syncAuthoringGuideMarkdown(targetFile, spec, { dryRun })
      if (jsonMode) {
        console.log(JSON.stringify({ ok: true, dryRun, ...res }, null, 2))
      } else {
        console.log(
          `[SYNC${dryRun ? ':DRY-RUN' : ''}] ${res.filePath} changed=${res.changed} sections=${res.sectionCount} doc_seal=${res.docSeal}`,
        )
      }
      return
    }

    throw new Error(`Unknown guide subcommand '${subcommand ?? ''}'. Expected render|check|sync.`)
  }

  if (command === 'blueprint' && subcommand === 'validate') {
    const file = getArgValue(args, '--file')
    const dir = getArgValue(args, '--dir')
    if (!file && !dir) {
      throw new Error('Provide --file <bp.procedure.json> or --dir <workspaceDir> for blueprint validate.')
    }

    const entries = file
      ? [
          {
            filePath: resolve(file),
            result: validateProcedureBlueprint(loadProcedureBlueprint(file)),
          },
        ]
      : discoverWorkspaceBlueprints(resolve(dir!)).map((item) => ({
          filePath: item.filePath,
          result: item.validation,
        }))

    const allValid = entries.length > 0 && entries.every((e) => e.result.valid)
    if (jsonMode) {
      console.log(JSON.stringify({ ok: allValid, count: entries.length, entries }, null, 2))
    } else {
      for (const e of entries) {
        console.log(
          `[${e.result.valid ? 'OK' : 'INVALID'}] ${e.filePath} strata=${JSON.stringify(e.result.topologicalStrata)}`,
        )
      }
    }
    if (!allValid) {
      process.exitCode = 1
    }
    return
  }

  if (command === 'pins' && subcommand === 'verify') {
    const registryPath =
      getArgValue(args, '--registry') ??
      join(DEFAULT_NOVEL_ENGINE_MD_META_DIR, 'recipes/registry.json')
    const vendorPinPath = getArgValue(args, '--vendor-pin') ?? DEFAULT_GOOGLE_TOOLS_PIN_PATH

    const mdMetaRegistry = verifyMdMetaRegistryPins(registryPath)
    const googleToolsPin = verifyGoogleToolsVendorPin(vendorPinPath)
    const ok = mdMetaRegistry.valid && googleToolsPin.valid
    if (jsonMode) {
      console.log(JSON.stringify({ ok, mdMetaRegistry, googleToolsPin }, null, 2))
    } else {
      console.log(
        `[PINS] valid=${ok} mdMetaRegistry=${mdMetaRegistry.checkedEntries} (${mdMetaRegistry.transferSeal}) googleTools=${googleToolsPin.verifiedFiles}/${googleToolsPin.totalFiles} (${googleToolsPin.transferSeal})`,
      )
    }
    if (!ok) {
      process.exitCode = 1
    }
    return
  }

  if (command === 'seal') {
    const targetFile = getArgValue(argv.slice(1), '--file')
    if (!targetFile) {
      throw new Error('Missing required --file <path> for seal.')
    }
    const absFile = resolve(targetFile)
    const fileSeal = computeFileTransferSeal(absFile)
    const withSections = hasFlag(argv.slice(1), '--markdown-sections')
    const sectionReport = withSections
      ? sealMdMetaDocument(extractMarkdownSectionsForSealing(readFileSync(absFile, 'utf8')))
      : undefined
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            filePath: absFile,
            transferSeal: fileSeal,
            ...(sectionReport ? { sectionReport } : {}),
          },
          null,
          2,
        ),
      )
    } else {
      console.log(`transferSeal=${fileSeal}${sectionReport ? ` doc_seal=${sectionReport.doc_seal} sections=${sectionReport.sections.length}` : ''}`)
    }
    return
  }

  if (command === 'vault') {
    const workspaceDir = resolve(getArgValue(args, '--workspace') ?? process.cwd())
    const vaultDir = getArgValue(args, '--vault-dir')
      ? resolve(getArgValue(args, '--vault-dir')!)
      : undefined

    if (subcommand === 'init') {
      const defaultBranch = getArgValue(args, '--branch') ?? 'main'
      const force = hasFlag(args, '--force')
      const manager = await initSpecVault({
        workspaceDir,
        ...(vaultDir ? { vaultDir } : {}),
        defaultBranch,
        force,
      })
      try {
        const cfg = manager.getConfig()
        if (jsonMode) {
          console.log(JSON.stringify({ ok: true, vaultDir: manager.vaultDir, config: cfg }, null, 2))
        } else {
          console.log(`[VAULT INIT] ${manager.vaultDir} defaultBranch=${cfg.defaultBranch} vaultId=${cfg.vaultId}`)
        }
      } finally {
        await manager.close()
      }
      return
    }

    if (subcommand === 'serve') {
      const serveVaultDir = vaultDir ?? resolve(workspaceDir, '.spec-vault')
      const host = getArgValue(args, '--host') ?? '127.0.0.1'
      const portRaw = getArgValue(args, '--port')
      const port = portRaw !== undefined ? Number(portRaw) : 8788
      if (!Number.isInteger(port) || port < 0 || port > 65_535) {
        throw new Error(`Invalid --port value '${portRaw ?? ''}': expected integer in 0..65535.`)
      }
      const authEnv = getArgValue(args, '--auth-env')
      const authSecretEnv = getArgValue(args, '--auth-secret-env')
      const authPolicyPath = getArgValue(args, '--auth-policy')
      const vaultKey = getArgValue(args, '--vault-key')
      const authEngine = createAuthEngineFromCliFlags({
        authEnvVar: authEnv,
        authSecretEnvVar: authSecretEnv,
        authPolicyPath,
        staticTokenSurfaces: ['vault', 'gateway'],
      })
      const store = new LocalSpecVaultStore(serveVaultDir)
      let handle: Awaited<ReturnType<typeof createSpecVaultNodeServer>>
      try {
        handle = await createSpecVaultNodeServer(store, {
          host,
          port,
          ...(authEngine !== undefined ? { auth: authEngine } : {}),
          ...(vaultKey ? { vaultKey } : {}),
        })
      } catch (err) {
        store.close()
        throw err
      }
      if (jsonMode) {
        console.log(
          JSON.stringify({
            ok: true,
            url: handle.url,
            port: handle.port,
            vaultDir: serveVaultDir,
            authEnabled: Boolean(authEngine),
          }),
        )
      } else {
        console.log(
          `[VAULT SERVE] listening=${handle.url} vaultDir=${serveVaultDir} auth=${Boolean(authEngine)}`,
        )
      }
      await new Promise<void>((resolveStop) => {
        let stopping = false
        const stop = () => {
          if (stopping) return
          stopping = true
          process.removeListener('SIGINT', stop)
          process.removeListener('SIGTERM', stop)
          void handle
            .close()
            .catch(() => {})
            .finally(() => {
              store.close()
              resolveStop()
            })
        }
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      })
      return
    }

    const manager = await openSpecVault({
      workspaceDir,
      ...(vaultDir ? { vaultDir } : {}),
    })

    try {
      if (subcommand === 'commit') {
        const message = getArgValue(args, '--message') ?? getArgValue(args, '-m')
        if (!message) {
          throw new Error('Missing required --message <msg> for vault commit.')
        }
        const branch = getArgValue(args, '--branch')
        const tspEntrypoint = getArgValue(args, '--entry')
        const tag = getArgValue(args, '--tag')
        const author = getArgValue(args, '--author')
        const runId = getArgValue(args, '--run-id')
        const model = getArgValue(args, '--model')
        const langfuseTraceId = getArgValue(args, '--langfuse-trace-id')
        const rejectBreaking = hasFlag(args, '--reject-breaking')
        const res = await manager.commitWorkspace({
          message,
          source: 'cli',
          ...(branch ? { branch } : {}),
          ...(tspEntrypoint ? { tspEntrypoint } : {}),
          ...(tag ? { tags: [tag] } : {}),
          ...(author ? { author } : {}),
          ...(runId ? { runId } : {}),
          ...(model ? { model } : {}),
          ...(langfuseTraceId ? { langfuseTraceId } : {}),
          rejectBreaking,
        })
        if (jsonMode) {
          console.log(
            JSON.stringify(
              {
                ok: true,
                commitId: res.commit.commitId,
                branch: res.commit.branch,
                files: res.commit.files.length,
                irDigest: res.commit.irDigest ?? null,
                remoteOutcomes: res.remoteOutcomes,
              },
              null,
              2,
            ),
          )
        } else {
          console.log(
            `[VAULT COMMIT] ${res.commit.branch} ${res.commit.commitId} files=${res.commit.files.length}`,
          )
        }
        return
      }

      if (subcommand === 'status') {
        const branch = getArgValue(args, '--branch')
        const st = await manager.status({ ...(branch ? { branch } : {}) })
        if (jsonMode) {
          console.log(JSON.stringify({ ok: true, ...st }, null, 2))
        } else {
          console.log(
            `[VAULT STATUS] branch=${st.branch} head=${st.headCommitId ?? '<none>'} dirty=${st.workspaceDirty} +${st.added.length} ~${st.modified.length} -${st.removed.length}`,
          )
        }
        return
      }

      if (subcommand === 'log') {
        const branch = getArgValue(args, '--branch')
        const limitRaw = getArgValue(args, '--limit')
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 20
        const commits = await manager.log({ ...(branch ? { branch } : {}), limit })
        if (jsonMode) {
          console.log(JSON.stringify({ ok: true, count: commits.length, commits }, null, 2))
        } else {
          for (const c of commits) {
            console.log(`${c.commitId} [${c.branch}] ${c.createdAt} ${c.message}`)
          }
        }
        return
      }

      if (subcommand === 'diff') {
        const baseRef = getArgValue(args, '--base')
        const targetRef = getArgValue(args, '--target') ?? 'HEAD'
        if (!baseRef) {
          throw new Error('Missing required --base <ref> for vault diff.')
        }
        const diff = await manager.diffRefs(baseRef, targetRef)
        if (jsonMode) {
          console.log(JSON.stringify({ ok: true, diff }, null, 2))
        } else {
          console.log(
            `[VAULT DIFF] ${diff.baseRef} -> ${diff.targetRef} files=${diff.fileDiffs.length} irChanges=${diff.irDiff?.changes.length ?? 0} bump=${diff.irDiff?.recommendedBump ?? 'none'}`,
          )
        }
        return
      }

      if (subcommand === 'branch') {
        const name = getArgValue(args, '--name')
        if (!name) {
          throw new Error('Missing required --name <branch> for vault branch.')
        }
        const fromRef = getArgValue(args, '--from') ?? 'HEAD'
        const ref = await manager.createBranch(name, fromRef)
        if (jsonMode) {
          console.log(JSON.stringify({ ok: true, ref }, null, 2))
        } else {
          console.log(`[VAULT BRANCH] created ${ref.name} -> ${ref.commitId}`)
        }
        return
      }

      if (subcommand === 'checkout') {
        const branch = getArgValue(args, '--branch')
        if (!branch) {
          throw new Error('Missing required --branch <name> for vault checkout.')
        }
        const restoreFiles = hasFlag(args, '--restore')
        await manager.checkoutBranch(branch, { restoreFiles })
        if (jsonMode) {
          console.log(JSON.stringify({ ok: true, branch, restoreFiles }, null, 2))
        } else {
          console.log(`[VAULT CHECKOUT] activeBranch=${branch} restoreFiles=${restoreFiles}`)
        }
        return
      }

      if (subcommand === 'tag') {
        const name = getArgValue(args, '--name')
        if (!name) {
          throw new Error('Missing required --name <tag> for vault tag.')
        }
        const targetRef = getArgValue(args, '--target') ?? 'HEAD'
        const ref = await manager.createTag(name, targetRef)
        if (jsonMode) {
          console.log(JSON.stringify({ ok: true, ref }, null, 2))
        } else {
          console.log(`[VAULT TAG] ${ref.name} -> ${ref.commitId}`)
        }
        return
      }

      if (subcommand === 'promote') {
        const sourceRef = getArgValue(args, '--from')
        const targetBranch = getArgValue(args, '--to')
        const message = getArgValue(args, '--message') ?? getArgValue(args, '-m')
        if (!sourceRef || !targetBranch || !message) {
          throw new Error('Missing --from <ref> --to <branch> --message <msg> for vault promote.')
        }
        const res = await manager.promoteRef({ sourceRef, targetBranch, message })
        if (jsonMode) {
          console.log(
            JSON.stringify(
              {
                ok: true,
                commitId: res.commit.commitId,
                branch: res.commit.branch,
                remoteOutcomes: res.remoteOutcomes,
              },
              null,
              2,
            ),
          )
        } else {
          console.log(`[VAULT PROMOTE] ${sourceRef} -> ${targetBranch} (${res.commit.commitId})`)
        }
        return
      }

      if (subcommand === 'restore') {
        const ref = getArgValue(args, '--ref')
        const commitId = getArgValue(args, '--commit')
        const filePath = getArgValue(args, '--file')
        const sectionId = getArgValue(args, '--section')
        const cleanExtraFiles = hasFlag(args, '--clean')
        const res = await manager.restoreSnapshot({
          ...(ref ? { ref } : {}),
          ...(commitId ? { commitId: commitId as `b3:${string}` } : {}),
          ...(filePath && !sectionId ? { paths: [filePath] } : {}),
          ...(filePath && sectionId ? { filePath, sectionId } : {}),
          cleanExtraFiles,
        })
        if (jsonMode) {
          console.log(JSON.stringify({ ok: true, ...res }, null, 2))
        } else {
          console.log(
            `[VAULT RESTORE] commit=${res.commitId} files=${res.restoredPaths.length}${res.restoredSection ? ` section=${res.restoredSection.sectionId}` : ''}`,
          )
        }
        return
      }

      if (subcommand === 'remote') {
        const action = args[1]
        if (action === 'add') {
          const name = getArgValue(args, '--name')
          const kind = VaultRemoteKindZodSchema.parse(getArgValue(args, '--kind') ?? 'http')
          const endpoint = getArgValue(args, '--endpoint')
          const syncMode = VaultRemoteSyncModeZodSchema.parse(
            getArgValue(args, '--sync-mode') ?? 'manual',
          )
          const authEnvVar = getArgValue(args, '--auth-env')
          if (!name || !endpoint) {
            throw new Error('Missing required --name <name> --endpoint <url|dir> for vault remote add.')
          }
          const updated = await manager.addRemote({
            name,
            kind,
            endpoint,
            syncMode,
            ...(authEnvVar ? { authEnvVar } : {}),
          })
          if (jsonMode) {
            console.log(JSON.stringify({ ok: true, remotes: updated.remotes }, null, 2))
          } else {
            console.log(`[VAULT REMOTE] added ${name} (${kind}) -> ${endpoint} mode=${syncMode}`)
          }
          return
        }
        if (action === 'list') {
          const remotes = manager.listRemotes()
          if (jsonMode) {
            console.log(JSON.stringify({ ok: true, remotes }, null, 2))
          } else {
            for (const r of remotes) {
              console.log(`${r.name}\t${r.kind}\t${r.syncMode}\t${r.endpoint}`)
            }
          }
          return
        }
        throw new Error(`Unknown vault remote action '${action ?? ''}'. Expected add|list.`)
      }

      if (
        subcommand === 'push' ||
        subcommand === 'fetch' ||
        subcommand === 'pull' ||
        subcommand === 'sync'
      ) {
        const remote = getArgValue(args, '--remote')
        const branch = getArgValue(args, '--branch')
        const restoreFiles = !hasFlag(args, '--no-restore')
        const outcome =
          subcommand === 'push'
            ? await manager.push({
                ...(remote ? { remote } : {}),
                ...(branch ? { branch } : {}),
              })
            : subcommand === 'fetch'
              ? await manager.fetch({
                  ...(remote ? { remote } : {}),
                  ...(branch ? { branch } : {}),
                })
              : subcommand === 'pull'
                ? await manager.pull({
                    ...(remote ? { remote } : {}),
                    ...(branch ? { branch } : {}),
                    restoreFiles,
                  })
                : await manager.sync({
                    ...(remote ? { remote } : {}),
                    ...(branch ? { branch } : {}),
                    restoreFiles,
                  })

        const ok = outcome.status !== 'conflict'
        if (jsonMode) {
          console.log(JSON.stringify({ ok, outcome }, null, 2))
        } else {
          console.log(
            `[VAULT ${subcommand.toUpperCase()}] remote=${outcome.remote} status=${outcome.status} local=${outcome.localCommitId ?? '<none>'} remoteTip=${outcome.remoteCommitId ?? '<none>'}`,
          )
        }
        if (!ok) {
          process.exitCode = 1
        }
        return
      }

      if (subcommand === 'verify') {
        const report = await manager.verifyIntegrity()
        if (jsonMode) {
          console.log(JSON.stringify(report, null, 2))
        } else {
          console.log(
            `[VAULT VERIFY] ok=${report.ok} commits=${report.checkedCommits} blobs=${report.checkedBlobs} refs=${report.checkedRefs} issues=${report.issues.length}`,
          )
        }
        if (!report.ok) {
          process.exitCode = 1
        }
        return
      }

      if (subcommand === 'gc') {
        const dryRun = !hasFlag(args, '--apply')
        const report = await manager.gc({ dryRun })
        if (jsonMode) {
          console.log(JSON.stringify({ ok: true, ...report }, null, 2))
        } else {
          console.log(
            `[VAULT GC] dryRun=${report.dryRun} keptCommits=${report.keptCommits} keptBlobs=${report.keptBlobs} prunedBlobs=${report.prunedBlobs} reclaimedBytes=${report.reclaimedBytes}`,
          )
        }
        return
      }

      if (subcommand === 'graph') {
        const ref = getArgValue(args, '--ref') ?? 'HEAD'
        const impactTarget = getArgValue(args, '--impact')
        const commit = await manager.resolveRef(ref)
        if (!commit) {
          throw new Error(`Ref '${ref}' does not resolve to any commit.`)
        }
        const irBytes = commit.irDigest ? await manager.store.getBlob(commit.irDigest) : null
        const ir = irBytes
          ? CliAuthoringSpecIrZodSchema.parse(
              JSON.parse(CliUtf8StringZodSchema.parse(new TextDecoder().decode(irBytes))),
            )
          : null
        const fileContents: Record<string, string> = {}
        for (const f of commit.files) {
          if (f.kind !== 'markdown') continue
          const blob = await manager.store.getBlob(f.digest)
          if (blob) {
            fileContents[f.path] = CliUtf8StringZodSchema.parse(new TextDecoder().decode(blob))
          }
        }
        const projection = projectVaultToSemanticGraph({ commit, ir, fileContents })
        const impact = impactTarget ? analyzeVaultImpact(projection, impactTarget) : null
        if (jsonMode) {
          console.log(JSON.stringify({ ok: true, projection, ...(impact ? { impact } : {}) }, null, 2))
        } else {
          console.log(
            `[VAULT GRAPH] commit=${commit.commitId} nodes=${projection.nodes.length} edges=${projection.edges.length}${impact ? ` impact(${impact.targetNodeId})=${impact.impactedNodes.length} cycles=${impact.cycles.length}` : ''}`,
          )
        }
        return
      }

      throw new Error(
        `Unknown vault subcommand '${subcommand ?? ''}'. Expected init|commit|status|log|diff|graph|branch|checkout|tag|promote|restore|remote|push|fetch|pull|sync|verify|gc|serve.`,
      )
    } finally {
      await manager.close()
    }
  }

  if (command === 'auth') {
    if (subcommand === 'issue') {
      const secretEnv = getArgValue(args, '--secret-env')
      if (!secretEnv) {
        throw new Error('Missing required --secret-env <ENV> for oa-authoring auth issue (never pass raw secrets on argv).')
      }
      const signingSecret = process.env[secretEnv]?.trim()
      if (!signingSecret) {
        throw new Error(`Environment variable '${secretEnv}' specified via --secret-env is missing or empty.`)
      }
      const sub = getArgValue(args, '--sub')
      if (!sub || !sub.trim()) {
        throw new Error('Missing required --sub <principalId> for oa-authoring auth issue.')
      }
      const scopes = getArgList(args, '--scopes')
      if (scopes.length === 0) {
        throw new Error('Missing required --scopes <s1,s2> for oa-authoring auth issue.')
      }
      const surfacesRaw = getArgList(args, '--surfaces')
      const surfaces: AuthSurfaceKind[] = surfacesRaw.map((s) => AuthSurfaceKindZodSchema.parse(s))
      const tenants = getArgList(args, '--tenants')
      const roles = getArgList(args, '--roles')
      const allowPaths = getArgList(args, '--allow-paths')
      const denyPaths = getArgList(args, '--deny-paths')
      const allowTools = getArgList(args, '--allow-tools')
      const denyTools = getArgList(args, '--deny-tools')
      const allowServers = getArgList(args, '--allow-servers')
      const allowBinaries = getArgList(args, '--allow-binaries')
      const allowAgents = getArgList(args, '--allow-agents')
      const allowVaultKeys = getArgList(args, '--allow-vault-keys')
      const allowRefs = getArgList(args, '--allow-refs')
      const allowWorkspaces = getArgList(args, '--allow-workspaces')
      const wsPolicyRaw = getArgValue(args, '--workspace-policy')
      const workspacePolicy: AuthWorkspacePolicyLevel | undefined = wsPolicyRaw
        ? AuthWorkspacePolicyLevelZodSchema.parse(wsPolicyRaw)
        : undefined
      const ttlRaw = getArgValue(args, '--ttl')
      const ttlSec = ttlRaw !== undefined ? Number(ttlRaw) : 3600
      if (!Number.isInteger(ttlSec) || ttlSec < 1) {
        throw new Error(`Invalid --ttl '${ttlRaw ?? ''}': expected positive integer seconds.`)
      }
      const kid = getArgValue(args, '--kid') ?? 'default'
      const iss = getArgValue(args, '--iss')
      const aud = getArgValue(args, '--aud')
      const name = getArgValue(args, '--name')

      const hasFs = allowPaths.length > 0 || denyPaths.length > 0 || workspacePolicy !== undefined
      const hasMcp = allowServers.length > 0 || allowTools.length > 0 || denyTools.length > 0
      const hasCli = allowBinaries.length > 0
      const hasAcp = allowAgents.length > 0 || workspacePolicy !== undefined
      const hasVault = allowVaultKeys.length > 0 || allowRefs.length > 0
      const hasStudio = allowWorkspaces.length > 0

      const token = await issueSignedAuthToken(
        {
          sub: sub.trim(),
          ...(name ? { name } : {}),
          ...(roles.length > 0 ? { roles } : {}),
          scopes,
          ...(surfaces.length > 0 ? { surfaces } : {}),
          ...(tenants.length > 0 ? { tenants } : {}),
          ...(hasFs
            ? {
                filesystem: {
                  ...(allowPaths.length > 0 ? { allowPaths } : {}),
                  ...(denyPaths.length > 0 ? { denyPaths } : {}),
                  ...(workspacePolicy ? { workspacePolicy } : {}),
                },
              }
            : {}),
          ...(hasMcp
            ? {
                mcp: {
                  ...(allowServers.length > 0 ? { allowServers } : {}),
                  ...(allowTools.length > 0 ? { allowTools } : {}),
                  ...(denyTools.length > 0 ? { denyTools } : {}),
                },
              }
            : {}),
          ...(hasCli ? { cli: { allowBinaries } } : {}),
          ...(hasAcp
            ? {
                acp: {
                  ...(allowAgents.length > 0 ? { allowAgents } : {}),
                  ...(workspacePolicy ? { maxWorkspacePolicy: workspacePolicy } : {}),
                },
              }
            : {}),
          ...(hasVault
            ? {
                vault: {
                  ...(allowVaultKeys.length > 0 ? { allowVaultKeys } : {}),
                  ...(allowRefs.length > 0 ? { allowRefs } : {}),
                },
              }
            : {}),
          ...(hasStudio ? { studio: { allowWorkspaces } } : {}),
          ttlSec,
          kid,
          ...(iss ? { iss } : {}),
          ...(aud ? { aud } : {}),
        },
        signingSecret,
      )
      const inspected = inspectSignedAuthToken(token)
      if (jsonMode) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              token,
              claims: inspected.claims,
            },
            null,
            2,
          ),
        )
      } else {
        console.log(token)
      }
      return
    }

    if (subcommand === 'verify') {
      const tokenEnv = getArgValue(args, '--token-env') ?? DEFAULT_AUTH_ENV_VAR
      const credential = extractCredentialFromEnv(process.env, tokenEnv)
      const engine = createAuthEngineFromCliFlags({
        authPolicyPath: getArgValue(args, '--policy'),
        authEnvVar: getArgValue(args, '--auth-env'),
        authSecretEnvVar: getArgValue(args, '--secret-env'),
        signingKeyId: getArgValue(args, '--kid') ?? 'default',
      })
      if (!engine) {
        throw new Error(
          'oa-authoring auth verify requires at least one of --secret-env <ENV>, --auth-env <ENV>, or --policy <policy.json>.',
        )
      }
      const surfaceRaw = getArgValue(args, '--surface') ?? 'gateway'
      const surface = AuthSurfaceKindZodSchema.parse(surfaceRaw)
      const requiredScopes = getArgList(args, '--scope')
      const tenant = getArgValue(args, '--tenant')
      const resource = getArgValue(args, '--resource')
      const decision = await engine.authenticateAndAuthorize(credential, {
        surface,
        action: 'cli:auth:verify',
        ...(requiredScopes.length > 0 ? { requiredScopes } : {}),
        ...(tenant ? { tenant } : {}),
        ...(resource ? { resource } : {}),
      })
      if (jsonMode) {
        console.log(JSON.stringify(decision, null, 2))
      } else {
        console.log(
          decision.allowed
            ? `[AUTH OK] principal=${decision.principal?.id ?? '<unknown>'} scheme=${decision.principal?.scheme ?? '<unknown>'} scopes=[${decision.principal?.scopes.join(',') ?? ''}]`
            : `[AUTH DENIED] code=${decision.code ?? 'DENIED'} reason=${decision.reason ?? 'Authorization denied'}`,
        )
      }
      if (!decision.allowed) {
        process.exitCode = 1
      }
      return
    }

    if (subcommand === 'inspect') {
      const tokenEnv = getArgValue(args, '--token-env') ?? DEFAULT_AUTH_ENV_VAR
      const rawToken = process.env[tokenEnv]?.trim()
      if (!rawToken) {
        throw new Error(`Environment variable '${tokenEnv}' is unset or empty.`)
      }
      const inspected = inspectSignedAuthToken(rawToken)
      if (jsonMode) {
        console.log(JSON.stringify(inspected, null, 2))
      } else if (inspected.ok && inspected.claims) {
        console.log(
          `[AUTH INSPECT] sub=${inspected.claims.sub} kid=${inspected.claims.kid ?? '<none>'} jti=${inspected.claims.jti} exp=${inspected.claims.exp} scopes=[${inspected.claims.scopes.join(',')}]`,
        )
      } else {
        console.error(`[AUTH INSPECT ERROR] ${inspected.error ?? 'Invalid token'}`)
      }
      if (!inspected.ok) {
        process.exitCode = 1
      }
      return
    }

    if (subcommand === 'check-policy') {
      const policyPath = getArgValue(args, '--policy')
      if (!policyPath) {
        throw new Error('Missing required --policy <policy.json> for oa-authoring auth check-policy.')
      }
      const rawText = CliUtf8StringZodSchema.parse(readFileSync(resolve(policyPath), 'utf8'))
      const result = validateAuthPolicySpec(CliJsonValueZodSchema.parse(JSON.parse(rawText)))
      if (jsonMode) {
        console.log(JSON.stringify(result, null, 2))
      } else {
        console.log(
          result.ok
            ? `[AUTH POLICY OK] id=${result.policy?.id ?? '<unknown>'} principals=${result.policy?.principals?.length ?? 0} routes=${result.policy?.gatewayRoutes?.length ?? 0} warnings=${result.diagnostics.length}`
            : `[AUTH POLICY INVALID] errors=${result.diagnostics.filter((d) => d.severity === 'error').length}`,
        )
        for (const diag of result.diagnostics) {
          console.log(`  [${diag.severity.toUpperCase()}] ${diag.code}: ${diag.message}`)
        }
      }
      if (!result.ok) {
        process.exitCode = 1
      }
      return
    }

    throw new Error(
      `Unknown auth subcommand '${subcommand ?? ''}'. Expected issue|verify|inspect|check-policy.`,
    )
  }

  if (command === 'scan') {
    const scanDir = resolve(getArgValue(args, '--dir') ?? '.')
    const include = getArgList(args, '--include')
    const exclude = getArgList(args, '--exclude')
    const scanAuthEngine = createAuthEngineFromCliFlags({
      authPolicyPath: getArgValue(args, '--auth-policy'),
      authEnvVar: getArgValue(args, '--auth-env'),
      authSecretEnvVar: getArgValue(args, '--auth-secret-env'),
      staticTokenSurfaces: ['filesystem', 'cli'],
    })
    const scanTokenEnv = getArgValue(args, '--token-env') ?? DEFAULT_AUTH_ENV_VAR
    const scanCredential = scanAuthEngine
      ? extractCredentialFromEnv(process.env, scanTokenEnv)
      : null
    const authFs = scanAuthEngine
      ? createAuthenticatedFilesystem({ rootDir: scanDir, engine: scanAuthEngine })
      : undefined

    if (subcommand === 'verify') {
      const baselinePath = getArgValue(args, '--baseline')
      if (!baselinePath) {
        throw new Error('Missing required --baseline <manifest.json> for oa-authoring scan verify.')
      }
      const baseline = loadScanManifest(baselinePath)
      const allowExtraFiles = hasFlag(args, '--allow-extra')
      const report = authFs
        ? await authFs.verify(baseline, { credential: scanCredential }, {
            allowExtraFiles,
            ...(include.length > 0 ? { include } : {}),
            ...(exclude.length > 0 ? { exclude } : {}),
          })
        : verifyWorkspaceAgainstManifest({
            workspaceDir: scanDir,
            baseline,
            allowExtraFiles,
            ...(include.length > 0 ? { include } : {}),
            ...(exclude.length > 0 ? { exclude } : {}),
          })
      if (jsonMode) {
        console.log(JSON.stringify(report, null, 2))
      } else {
        console.log(
          `[SCAN VERIFY] ok=${report.ok} files=${report.checkedFiles} sections=${report.checkedSections} issues=${report.issues.length} expected=${report.expectedTreeDigest} actual=${report.actualTreeDigest}`,
        )
      }
      if (!report.ok) {
        process.exitCode = 1
      }
      return
    }

    if (subcommand === 'diff') {
      const basePath = getArgValue(args, '--base')
      if (!basePath) {
        throw new Error('Missing required --base <manifest.json> for oa-authoring scan diff.')
      }
      const targetPath = getArgValue(args, '--target')
      const baseManifest = loadScanManifest(basePath)
      const nextManifest = targetPath
        ? loadScanManifest(targetPath)
        : authFs
          ? (
              await authFs.scan({ credential: scanCredential }, {
                cachePath: getArgValue(args, '--cache'),
                noCache: hasFlag(args, '--no-cache'),
                ...(include.length > 0 ? { include } : {}),
                ...(exclude.length > 0 ? { exclude } : {}),
              })
            ).manifest
          : scanWorkspace({
              workspaceDir: scanDir,
              cachePath: getArgValue(args, '--cache'),
              noCache: hasFlag(args, '--no-cache'),
              ...(include.length > 0 ? { include } : {}),
              ...(exclude.length > 0 ? { exclude } : {}),
            }).manifest
      const diff = diffWorkspaceScans(baseManifest, nextManifest)
      if (jsonMode) {
        console.log(JSON.stringify({ ok: true, diff }, null, 2))
      } else {
        console.log(
          `[SCAN DIFF] changed=${diff.treeChanged} +${diff.added.length} ~${diff.modified.length} -${diff.removed.length} changedSections=${diff.changedSectionTargets.length}`,
        )
      }
      return
    }

    const outPath = getArgValue(args, '--out')
    const cachePath = getArgValue(args, '--cache')
    const noCache = hasFlag(args, '--no-cache')
    const res = authFs
      ? await authFs.scan({ credential: scanCredential }, {
          cachePath,
          noCache,
          ...(include.length > 0 ? { include } : {}),
          ...(exclude.length > 0 ? { exclude } : {}),
        })
      : scanWorkspace({
          workspaceDir: scanDir,
          cachePath,
          noCache,
          ...(include.length > 0 ? { include } : {}),
          ...(exclude.length > 0 ? { exclude } : {}),
        })
    if (outPath) {
      saveScanManifest(outPath, res.manifest)
    }
    if (jsonMode) {
      console.log(JSON.stringify({ ok: true, manifest: res.manifest }, null, 2))
    } else {
      const st = res.manifest.stats
      console.log(
        `[SCAN] tree=${res.manifest.treeDigest} files=${st.totalFiles} md=${st.markdownFiles} sections=${st.totalSections} cache=${st.cacheHits}/${st.cacheHits + st.cacheMisses}`,
      )
    }
    return
  }

  throw new Error(`Unknown command '${command ?? ''}'. Run 'oa-authoring --help'.`)
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
