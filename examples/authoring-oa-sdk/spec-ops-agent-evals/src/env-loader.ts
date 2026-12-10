/**
 * Safe environment loader for OpenAI GPT-6 & Langfuse Cloud credentials.
 * Resolves local `.env` files without ever echoing, logging, or serializing secrets.
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const EVALS_DIR = resolve(import.meta.dirname, '..')
const EXAMPLE_DIR = resolve(EVALS_DIR, '..')
const SPEC_OPS_DIR = resolve(EXAMPLE_DIR, 'spec-ops')
const OA_SDK_ROOT = resolve(EXAMPLE_DIR, '../..')

const envLangfuseCandidates = (process.env.LANGFUSE_ENV_CANDIDATES ?? '')
  .split(/[:,]/)
  .map((p) => p.trim())
  .filter(Boolean)

export const DEFAULT_LOCAL_LANGFUSE_ENV_CANDIDATES = [
  ...envLangfuseCandidates,
  '/Users/junwoobang/workflow/prompt-eval-platform/.env',
  '/Users/junwoobang/workflow/purpose-output-platform/.env',
  '/Users/junwoobang/workflow/agent-town/.env',
  '/Users/junwoobang/workflow/kgrag/packages/semantica/.env',
] as const

export interface LangfuseCredentialsConfig {
  readonly enabled: true
  readonly publicKey: string
  readonly secretKey: string
  readonly baseUrl: string
  readonly source: string
}

export interface EvalEnvironmentConfig {
  readonly openaiApiKey: string
  readonly openaiBaseUrl: string
  readonly openaiEnvSource: string
  readonly langfuse: LangfuseCredentialsConfig | { readonly enabled: false; readonly reason: string }
}

export interface SafeEnvSummary {
  readonly openaiBaseUrl: string
  readonly openaiEnvSource: string
  readonly langfuseEnabled: boolean
  readonly langfuseBaseUrl?: string
  readonly langfuseEnvSource?: string
  readonly langfuseReason?: string
}

function parseDotEnvFile(envFilePath: string): Record<string, string> {
  if (!existsSync(envFilePath)) {
    return {}
  }
  const parsed: Record<string, string> = {}
  const lines = readFileSync(envFilePath, 'utf8').split(/\r?\n/)
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const clean = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trim()
      : trimmed
    const eqIdx = clean.indexOf('=')
    if (eqIdx <= 0) continue
    const key = clean.slice(0, eqIdx).trim()
    let val = clean.slice(eqIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    if (key) parsed[key] = val
  }
  return parsed
}

function isPlaceholderSecret(val: string): boolean {
  const lower = val.toLowerCase()
  return (
    !val ||
    lower.includes('your_') ||
    lower.includes('changeme') ||
    lower.includes('example') ||
    lower.endsWith('...')
  )
}

export function loadEvalEnvironment(options?: {
  readonly openaiEnvFile?: string
  readonly langfuseEnvFile?: string
  readonly disableLangfuse?: boolean
  readonly requireOpenAi?: boolean
}): EvalEnvironmentConfig {
  const openaiCandidates = [
    ...(options?.openaiEnvFile ? [resolve(options.openaiEnvFile)] : []),
    resolve(EVALS_DIR, '.env.local'),
    resolve(EVALS_DIR, '.env'),
    resolve(SPEC_OPS_DIR, '.env.local'),
    resolve(SPEC_OPS_DIR, '.env'),
    resolve(OA_SDK_ROOT, '.env.local'),
    resolve(OA_SDK_ROOT, '.env'),
  ]

  let openaiApiKey = (process.env.OPENAI_API_KEY ?? '').trim()
  let openaiBaseUrl = (process.env.OPENAI_BASE_URL ?? '').trim()
  let openaiEnvSource = openaiApiKey ? 'process.env' : 'unresolved'

  for (const candidate of openaiCandidates) {
    if (!existsSync(candidate)) continue
    const vars = parseDotEnvFile(candidate)
    if (!openaiApiKey && vars.OPENAI_API_KEY && !isPlaceholderSecret(vars.OPENAI_API_KEY)) {
      openaiApiKey = vars.OPENAI_API_KEY.trim()
      openaiEnvSource = candidate
    }
    if (!openaiBaseUrl && vars.OPENAI_BASE_URL) {
      openaiBaseUrl = vars.OPENAI_BASE_URL.trim()
    }
    if (openaiApiKey) break
  }

  if (!openaiApiKey && options?.requireOpenAi !== false) {
    throw new Error(
      'OPENAI_API_KEY was not found in process.env or local oa-sdk/.env files.',
    )
  }

  const normalizedOpenAiBaseUrl = (openaiBaseUrl || 'https://api.openai.com/v1')
    .trim()
    .replace(/\/$/, '')

  if (options?.disableLangfuse) {
    return {
      openaiApiKey,
      openaiBaseUrl: normalizedOpenAiBaseUrl,
      openaiEnvSource,
      langfuse: { enabled: false, reason: 'disabled-by-flag' },
    }
  }

  const envPk = (process.env.LANGFUSE_PUBLIC_KEY ?? '').trim()
  const envSk = (process.env.LANGFUSE_SECRET_KEY ?? '').trim()
  const envBase = (
    process.env.LANGFUSE_BASE_URL ??
    process.env.LANGFUSE_HOST ??
    ''
  ).trim()

  if (
    envPk &&
    envSk &&
    envBase &&
    !isPlaceholderSecret(envPk) &&
    !isPlaceholderSecret(envSk)
  ) {
    return {
      openaiApiKey,
      openaiBaseUrl: normalizedOpenAiBaseUrl,
      openaiEnvSource,
      langfuse: {
        enabled: true,
        publicKey: envPk,
        secretKey: envSk,
        baseUrl: envBase.replace(/\/$/, ''),
        source: 'process.env',
      },
    }
  }

  const langfuseCandidates = [
    ...(options?.langfuseEnvFile ? [resolve(options.langfuseEnvFile)] : []),
    resolve(EVALS_DIR, '.env.local'),
    resolve(EVALS_DIR, '.env'),
    resolve(OA_SDK_ROOT, '.env.local'),
    resolve(OA_SDK_ROOT, '.env'),
    ...DEFAULT_LOCAL_LANGFUSE_ENV_CANDIDATES,
  ]

  for (const candidate of langfuseCandidates) {
    if (!existsSync(candidate)) continue
    const vars = parseDotEnvFile(candidate)
    const pk = (vars.LANGFUSE_PUBLIC_KEY ?? '').trim()
    const sk = (vars.LANGFUSE_SECRET_KEY ?? '').trim()
    const base = (vars.LANGFUSE_BASE_URL ?? vars.LANGFUSE_HOST ?? '').trim()
    const flagEnabled = (vars.LANGFUSE_ENABLED ?? 'true').trim().toLowerCase() !== 'false'
    if (
      flagEnabled &&
      pk &&
      sk &&
      base &&
      !isPlaceholderSecret(pk) &&
      !isPlaceholderSecret(sk)
    ) {
      return {
        openaiApiKey,
        openaiBaseUrl: normalizedOpenAiBaseUrl,
        openaiEnvSource,
        langfuse: {
          enabled: true,
          publicKey: pk,
          secretKey: sk,
          baseUrl: base.replace(/\/$/, ''),
          source: candidate,
        },
      }
    }
  }

  return {
    openaiApiKey,
    openaiBaseUrl: normalizedOpenAiBaseUrl,
    openaiEnvSource,
    langfuse: {
      enabled: false,
      reason: 'no-valid-langfuse-credentials-found',
    },
  }
}

export function summarizeEvalEnvironment(
  env: EvalEnvironmentConfig,
): SafeEnvSummary {
  return {
    openaiBaseUrl: env.openaiBaseUrl,
    openaiEnvSource: env.openaiEnvSource,
    langfuseEnabled: env.langfuse.enabled,
    ...(env.langfuse.enabled
      ? {
          langfuseBaseUrl: env.langfuse.baseUrl,
          langfuseEnvSource: env.langfuse.source,
        }
      : { langfuseReason: env.langfuse.reason }),
  }
}
