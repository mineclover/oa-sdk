/**
 * [COMPAT:AUTH-GATEWAY]
 * Dedicated regression & quarantine guard for `@oa-sdk/authoring-kit`'s deprecated
 * `@oa-sdk/auth-gateway` backward-compatibility shims (`src/compat/auth-gateway/*`).
 *
 * Delete this entire test file together with `src/compat/auth-gateway/` when removing
 * legacy `@oa-sdk/authoring-kit/{aop,auth-edge}` re-exports (see
 * `src/compat/auth-gateway/README.md`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as canonicalAop from '@oa-sdk/auth-gateway/aop'
import * as canonicalAuth from '@oa-sdk/auth-gateway/auth'
import * as canonicalGateway from '@oa-sdk/auth-gateway/gateway'
import * as canonicalNode from '@oa-sdk/auth-gateway/node'
import * as compatAop from '../src/compat/auth-gateway/aop.js'
import * as compatEdge from '../src/compat/auth-gateway/edge.js'
import * as compatFull from '../src/compat/auth-gateway/full.js'

const PKG_ROOT = resolve(import.meta.dirname, '..')
const SRC_ROOT = join(PKG_ROOT, 'src')

function collectTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry)
    const st = statSync(abs)
    if (st.isDirectory()) {
      out.push(...collectTsFiles(abs))
    } else if (entry.endsWith('.ts')) {
      out.push(abs)
    }
  }
  return out
}

describe('[COMPAT:AUTH-GATEWAY] Backward-Compatibility Quarantine & Removal Readiness', () => {
  it('1. preserves exact runtime symbol identity with canonical @oa-sdk/auth-gateway exports', () => {
    expect(compatAop.AOP_ORDER).toBe(canonicalAop.AOP_ORDER)
    expect(compatAop.createAspectWeaver).toBe(canonicalAop.createAspectWeaver)
    expect(compatAop.weaveFunction).toBe(canonicalAop.weaveFunction)
    expect(compatEdge.createAuthEngine).toBe(canonicalAuth.createAuthEngine)
    expect(compatEdge.createAuthGateway).toBe(canonicalGateway.createAuthGateway)
    expect(compatEdge.weaveMcpToolHandler).toBe(canonicalAuth.weaveMcpToolHandler)
    expect(compatFull.createAuthGatewayNodeServer).toBe(canonicalNode.createAuthGatewayNodeServer)
    expect(compatFull.loadAuthPolicyFile).toBe(canonicalNode.loadAuthPolicyFile)
    expect(compatFull.authorizeCliInvocation).toBe(canonicalNode.authorizeCliInvocation)
  })

  it('2. keeps legacy dist/aop/index.js and dist/auth-edge/edge.js self-contained pure Web Standard', () => {
    for (const rel of ['dist/aop/index.js', 'dist/auth-edge/edge.js']) {
      const abs = join(PKG_ROOT, rel)
      expect(existsSync(abs), `${rel} must be built`).toBe(true)
      const content = readFileSync(abs, 'utf8')
      expect(content).not.toMatch(/from\s+["']node:/)
      expect(content).not.toMatch(/require\(["']node:/)
      expect(content).not.toMatch(/\bBuffer\./)
    }
  })

  it('3. enforces strict quarantine: zero internal src/ files import compat/auth-gateway except the 3 tagged barrel files', () => {
    const allowedCompatReferrers = new Set([
      'index.ts',
      'auth/index.ts',
      'vault/edge.ts',
    ])

    const violations: string[] = []
    for (const abs of collectTsFiles(SRC_ROOT)) {
      const rel = relative(SRC_ROOT, abs).replaceAll('\\', '/')
      if (rel.startsWith('compat/auth-gateway/')) continue
      const text = readFileSync(abs, 'utf8')
      if (text.includes('compat/auth-gateway')) {
        if (!allowedCompatReferrers.has(rel)) {
          violations.push(`unexpected compat import in src/${rel}`)
        } else if (!text.includes('[COMPAT:AUTH-GATEWAY]')) {
          violations.push(`missing [COMPAT:AUTH-GATEWAY] marker in src/${rel}`)
        }
      }
    }

    expect(violations).toEqual([])
  })
})
