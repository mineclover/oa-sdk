/**
 * Cloudflare Workers + SQLite Durable Object + R2 Worker hosting `@oa-sdk/authoring-kit/vault-edge`.
 *
 * Zero `nodejs_compat`, zero `node:*`, zero `Buffer` — pure Web Standard runtime.
 * Run `wrangler types` after any `wrangler.jsonc` binding changes to refresh `worker-configuration.d.ts`.
 */

import { DurableObject } from 'cloudflare:workers'
import {
  createCloudflareDurableObjectVault,
  createCloudflareVaultWorker,
  createEdgeVaultAuthEngineFromEnv,
  type VaultDoStorageLike,
  type VaultR2BucketLike,
} from '../../../../packages/authoring-kit/dist/vault-edge/edge.js'

export interface VaultEdgeWorkerEnv extends Env {
  /** Bearer token configured via `wrangler secret put VAULT_TOKEN` (never committed). */
  readonly VAULT_TOKEN?: string
  /** Optional HMAC-SHA256 signing secret enabling `oa1.*` scoped & tenant-bound capability tokens. */
  readonly VAULT_SIGNING_SECRET?: string
  /** Optional `oa-auth-policy/v1` JSON string for declarative multi-principal edge policies. */
  readonly VAULT_AUTH_POLICY_JSON?: string
}

export class SpecVaultDurableObject extends DurableObject<VaultEdgeWorkerEnv> {
  private vault: ReturnType<typeof createCloudflareDurableObjectVault> | undefined

  constructor(ctx: DurableObjectState, env: VaultEdgeWorkerEnv) {
    super(ctx, env)
  }

  private getVault(): ReturnType<typeof createCloudflareDurableObjectVault> {
    if (!this.vault) {
      const basePrefix = (this.env.R2_KEY_PREFIX || 'spec-vault').replace(/\/+$/, '')
      const tenantPrefix = `${basePrefix}/${this.ctx.id.toString()}`
      const auth = createEdgeVaultAuthEngineFromEnv(this.env)
      this.vault = createCloudflareDurableObjectVault(
        this.ctx.storage as unknown as VaultDoStorageLike,
        {
          r2Bucket: this.env.VAULT_BLOBS as unknown as VaultR2BucketLike,
          r2KeyPrefix: tenantPrefix,
          ...(auth ? { auth } : { authToken: this.env.VAULT_TOKEN ?? '' }),
        },
      )
    }
    return this.vault
  }

  override async fetch(request: Request): Promise<Response> {
    const startMs = Date.now()
    const url = new URL(request.url)
    const response = await this.getVault().fetch(request)
    console.log(
      JSON.stringify({
        event: 'spec_vault.do.request',
        method: request.method,
        path: url.pathname,
        status: response.status,
        durationMs: Date.now() - startMs,
      }),
    )
    return response
  }
}

const vaultRouter = createCloudflareVaultWorker()

export default {
  async fetch(request: Request, env: VaultEdgeWorkerEnv): Promise<Response> {
    const hasStaticToken = Boolean(env.VAULT_TOKEN?.trim())
    const hasSigningSecret = Boolean(env.VAULT_SIGNING_SECRET?.trim())
    const hasPolicy = Boolean(env.VAULT_AUTH_POLICY_JSON?.trim())
    if (!hasStaticToken && !hasSigningSecret && !hasPolicy) {
      return new Response(
        JSON.stringify({
          error: 'VAULT_TOKEN_NOT_CONFIGURED',
          detail:
            'Set VAULT_TOKEN, VAULT_SIGNING_SECRET, or VAULT_AUTH_POLICY_JSON via `wrangler secret put` before serving traffic.',
        }),
        {
          status: 503,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        },
      )
    }
    return vaultRouter.fetch(request, {
      SPEC_VAULT: env.SPEC_VAULT,
      DEFAULT_VAULT_KEY: env.DEFAULT_VAULT_KEY,
      ...(env.VAULT_TOKEN !== undefined ? { VAULT_TOKEN: env.VAULT_TOKEN } : {}),
      ...(env.VAULT_SIGNING_SECRET !== undefined
        ? { VAULT_SIGNING_SECRET: env.VAULT_SIGNING_SECRET }
        : {}),
      ...(env.VAULT_AUTH_POLICY_JSON !== undefined
        ? { VAULT_AUTH_POLICY_JSON: env.VAULT_AUTH_POLICY_JSON }
        : {}),
    })
  },
} satisfies ExportedHandler<VaultEdgeWorkerEnv>
