/**
 * Pure Web-Standard 2-Pass Unidirectional Resource Lifecycle FSM, External ReBAC / OpenFGA
 * Delegation Hook (`AOP_ORDER.PASS2_INSTANCE = 25`), and `#20` Non-Circular Observation Plane
 * (`Structural-Zero Leak Detector` + `Cramér's V Orthogonality Drift Analyzer`)
 * (`@oa-sdk/auth-gateway/fsm`).
 *
 * Security invariants enforced:
 *   - `INV-01`: `adminResourceBypass = false` — admin roles NEVER bypass `UNREGISTERED` owner
 *     isolation or `DELEGATED` ReBAC tuples.
 *   - `INV-02`: Fail-Closed (`HTTP 503 REBAC_UNAVAILABLE`) on external ReBAC/OpenFGA errors.
 *   - `INV-03`: Unidirectional FSM (`UNREGISTERED -> REGISTERED -> DELEGATED`); reverse
 *     transitions are permanently rejected with `InvalidLifecycleTransitionError` (`HTTP 409`).
 *   - `INV-07`: Non-circular telemetry — `passLayer` is recorded independently from `rebacCalled`
 *     so accidental ReBAC calls during Pass 1 / UNREGISTERED / REGISTERED are caught immediately
 *     as `#20 Structural-Zero` violations.
 *
 * ZERO `node:*` imports, ZERO `Buffer`.
 */

import { AOP_ORDER, type AopAspect, type AopJoinPoint, type AopPointcut } from './aop.js'
import {
  AUTHZ_ATTR_DENY_REASON,
  AUTHZ_ATTR_LIFECYCLE_STATE,
  AUTHZ_ATTR_PASS_LAYER,
  AUTHZ_ATTR_REBAC_CALLED,
} from './coord-index.js'

export type ResourceLifecycleState = 'UNREGISTERED' | 'REGISTERED' | 'DELEGATED'

export type AuthzPassLayer =
  | 'edge_guard'
  | 'auth'
  | 'pass1_bitmap'
  | 'pass1_matrix'
  | 'pass2_unregistered'
  | 'pass2_registered'
  | 'pass2_delegated'

export interface ResourceLifecyclePolicy {
  readonly resourceKey: string
  readonly resourceType: string
  readonly resourceId: string
  readonly ownerId: string
  readonly state: ResourceLifecycleState
  readonly policyRef?: string | undefined
  readonly graphRootId?: string | undefined
  readonly updatedAt: string
}

export class InvalidLifecycleTransitionError extends Error {
  readonly code = 'INVALID_TRANSITION' as const
  readonly httpStatus = 409 as const
  readonly fromState: ResourceLifecycleState
  readonly toState: ResourceLifecycleState

  constructor(fromState: ResourceLifecycleState, toState: ResourceLifecycleState, resourceKey: string) {
    super(
      `Illegal reverse or duplicate lifecycle transition '${fromState} -> ${toState}' for '${resourceKey}'.`,
    )
    this.name = 'InvalidLifecycleTransitionError'
    this.fromState = fromState
    this.toState = toState
  }
}

export class Pass2LifecycleError extends Error {
  readonly code:
    | 'UNREGISTERED_OWNER_ONLY'
    | 'REGISTERED_POLICY_DENIED'
    | 'REBAC_DENIED'
    | 'REBAC_UNAVAILABLE'
  readonly httpStatus: 403 | 503
  readonly jsonRpcCode: number
  readonly lifecycleState: ResourceLifecycleState
  readonly rebacCalled: boolean

  constructor(params: {
    readonly code:
      | 'UNREGISTERED_OWNER_ONLY'
      | 'REGISTERED_POLICY_DENIED'
      | 'REBAC_DENIED'
      | 'REBAC_UNAVAILABLE'
    readonly message: string
    readonly lifecycleState: ResourceLifecycleState
    readonly rebacCalled: boolean
  }) {
    super(params.message)
    this.name = 'Pass2LifecycleError'
    this.code = params.code
    this.httpStatus = params.code === 'REBAC_UNAVAILABLE' ? 503 : 403
    this.jsonRpcCode = this.httpStatus === 503 ? -32053 : -32003
    this.lifecycleState = params.lifecycleState
    this.rebacCalled = params.rebacCalled
  }
}

// ============================================================================
// 1. Multi-Tenant Canonical Key & Unidirectional FSM Store
// ============================================================================

export function canonicalLifecycleResourceKey(params: {
  readonly resourceType: string
  readonly resourceId: string
  readonly tenantId?: string | undefined
  readonly defaultTenant?: string | undefined
}): string {
  const cleanType = params.resourceType.trim()
  const cleanId = params.resourceId.trim()
  const cleanTenant = params.tenantId?.trim()
  if (cleanTenant && (!params.defaultTenant || cleanTenant !== params.defaultTenant)) {
    return `org:${cleanTenant}/${cleanType}:${cleanId}`
  }
  return `${cleanType}:${cleanId}`
}

export function canTransitionLifecycleState(
  from: ResourceLifecycleState,
  to: ResourceLifecycleState,
): boolean {
  if (from === 'UNREGISTERED' && (to === 'REGISTERED' || to === 'DELEGATED')) return true
  if (from === 'REGISTERED' && to === 'DELEGATED') return true
  return false
}

export interface ResourceLifecyclePolicyStore {
  resolve(resourceKey: string): Promise<ResourceLifecyclePolicy | null> | ResourceLifecyclePolicy | null
  create(input: {
    readonly resourceKey: string
    readonly resourceType: string
    readonly resourceId: string
    readonly ownerId: string
  }): Promise<ResourceLifecyclePolicy> | ResourceLifecyclePolicy
  register(
    resourceKey: string,
    opts?: { readonly policyRef?: string | undefined },
  ): Promise<ResourceLifecyclePolicy> | ResourceLifecyclePolicy
  delegate(
    resourceKey: string,
    opts?: { readonly graphRootId?: string | undefined },
  ): Promise<ResourceLifecyclePolicy> | ResourceLifecyclePolicy
}

export class InMemoryResourceLifecycleStore implements ResourceLifecyclePolicyStore {
  private readonly policies = new Map<string, ResourceLifecyclePolicy>()

  resolve(resourceKey: string): ResourceLifecyclePolicy | null {
    return this.policies.get(resourceKey) ?? null
  }

  create(input: {
    readonly resourceKey: string
    readonly resourceType: string
    readonly resourceId: string
    readonly ownerId: string
  }): ResourceLifecyclePolicy {
    if (this.policies.has(input.resourceKey)) {
      throw new Error(`Resource lifecycle policy already exists for '${input.resourceKey}'.`)
    }
    const policy: ResourceLifecyclePolicy = {
      resourceKey: input.resourceKey,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      ownerId: input.ownerId,
      state: 'UNREGISTERED',
      updatedAt: new Date().toISOString(),
    }
    this.policies.set(input.resourceKey, policy)
    return policy
  }

  register(
    resourceKey: string,
    opts?: { readonly policyRef?: string | undefined },
  ): ResourceLifecyclePolicy {
    const existing = this.policies.get(resourceKey)
    if (!existing) {
      throw new Error(`Resource lifecycle policy not found: '${resourceKey}'.`)
    }
    if (!canTransitionLifecycleState(existing.state, 'REGISTERED')) {
      throw new InvalidLifecycleTransitionError(existing.state, 'REGISTERED', resourceKey)
    }
    const updated: ResourceLifecyclePolicy = {
      ...existing,
      state: 'REGISTERED',
      ...(opts?.policyRef ? { policyRef: opts.policyRef } : {}),
      updatedAt: new Date().toISOString(),
    }
    this.policies.set(resourceKey, updated)
    return updated
  }

  delegate(
    resourceKey: string,
    opts?: { readonly graphRootId?: string | undefined },
  ): ResourceLifecyclePolicy {
    const existing = this.policies.get(resourceKey)
    if (!existing) {
      throw new Error(`Resource lifecycle policy not found: '${resourceKey}'.`)
    }
    if (!canTransitionLifecycleState(existing.state, 'DELEGATED')) {
      throw new InvalidLifecycleTransitionError(existing.state, 'DELEGATED', resourceKey)
    }
    const updated: ResourceLifecyclePolicy = {
      ...existing,
      state: 'DELEGATED',
      ...(opts?.graphRootId ? { graphRootId: opts.graphRootId } : {}),
      updatedAt: new Date().toISOString(),
    }
    this.policies.set(resourceKey, updated)
    return updated
  }
}

// ============================================================================
// 2. Pass-2 Evaluation (3-State FSM + External ReBAC/OpenFGA Port)
// ============================================================================

export interface InstancePolicyCheckRequest {
  readonly principalId: string
  readonly roles: readonly string[]
  readonly tenantId?: string | undefined
  readonly surface: string
  readonly resourceType: string
  readonly resourceId: string
  readonly resourceKey: string
  readonly action: string
  readonly policy: ResourceLifecyclePolicy
}

export interface InstancePolicyDecision {
  readonly allowed: boolean
  readonly reason?: string | undefined
}

/**
 * Pluggable external ReBAC / OpenFGA / Cerbos evaluator invoked ONLY for `DELEGATED` resources.
 */
export type InstancePolicyEvaluator = (
  request: InstancePolicyCheckRequest,
) => Promise<InstancePolicyDecision> | InstancePolicyDecision

export type RegisteredPolicyRule = (
  request: InstancePolicyCheckRequest,
) => Promise<boolean> | boolean

export interface EvaluateLifecyclePass2Result {
  readonly allowed: boolean
  readonly lifecycleState: ResourceLifecycleState
  readonly passLayer: 'pass2_unregistered' | 'pass2_registered' | 'pass2_delegated'
  readonly rebacCalled: boolean
  readonly code?:
    | 'UNREGISTERED_OWNER_ONLY'
    | 'REGISTERED_POLICY_DENIED'
    | 'REBAC_DENIED'
    | 'REBAC_UNAVAILABLE'
    | undefined
  readonly reason?: string | undefined
}

export async function evaluateLifecyclePass2(params: {
  readonly store: ResourceLifecyclePolicyStore
  readonly rebac?: InstancePolicyEvaluator | undefined
  readonly registeredPolicyRule?: RegisteredPolicyRule | undefined
  readonly defaultStateWhenMissing?: ResourceLifecycleState | undefined
  readonly principalId: string
  readonly roles: readonly string[]
  readonly tenantId?: string | undefined
  readonly defaultTenant?: string | undefined
  readonly surface: string
  readonly resourceType: string
  readonly resourceId: string
  readonly action: string
}): Promise<EvaluateLifecyclePass2Result> {
  const resourceKey = canonicalLifecycleResourceKey({
    resourceType: params.resourceType,
    resourceId: params.resourceId,
    tenantId: params.tenantId,
    defaultTenant: params.defaultTenant,
  })

  const existing = await params.store.resolve(resourceKey)
  const policy: ResourceLifecyclePolicy = existing ?? {
    resourceKey,
    resourceType: params.resourceType,
    resourceId: params.resourceId,
    ownerId: '',
    state: params.defaultStateWhenMissing ?? 'UNREGISTERED',
    updatedAt: new Date(0).toISOString(),
  }

  const checkReq: InstancePolicyCheckRequest = {
    principalId: params.principalId,
    roles: params.roles,
    ...(params.tenantId ? { tenantId: params.tenantId } : {}),
    surface: params.surface,
    resourceType: params.resourceType,
    resourceId: params.resourceId,
    resourceKey,
    action: params.action,
    policy,
  }

  // State 1: UNREGISTERED — strictly owner-only, 0 ReBAC calls, INV-01 no admin bypass
  if (policy.state === 'UNREGISTERED') {
    const isOwner = policy.ownerId !== '' && policy.ownerId === params.principalId
    return {
      allowed: isOwner,
      lifecycleState: 'UNREGISTERED',
      passLayer: 'pass2_unregistered',
      rebacCalled: false,
      ...(isOwner
        ? {}
        : {
            code: 'UNREGISTERED_OWNER_ONLY' as const,
            reason: `Resource '${resourceKey}' is UNREGISTERED (private draft; owner-only, no admin bypass).`,
          }),
    }
  }

  // State 2: REGISTERED — declarative local policy rule, 0 ReBAC calls
  if (policy.state === 'REGISTERED') {
    const isOwner = policy.ownerId !== '' && policy.ownerId === params.principalId
    const allowed = isOwner
      ? true
      : params.registeredPolicyRule
        ? await params.registeredPolicyRule(checkReq)
        : false
    return {
      allowed,
      lifecycleState: 'REGISTERED',
      passLayer: 'pass2_registered',
      rebacCalled: false,
      ...(allowed
        ? {}
        : {
            code: 'REGISTERED_POLICY_DENIED' as const,
            reason: `Resource '${resourceKey}' denied by REGISTERED declarative policy.`,
          }),
    }
  }

  // State 3: DELEGATED — external ReBAC / OpenFGA check, Fail-Closed 503 on outage (INV-02)
  if (!params.rebac) {
    return {
      allowed: false,
      lifecycleState: 'DELEGATED',
      passLayer: 'pass2_delegated',
      rebacCalled: true,
      code: 'REBAC_UNAVAILABLE',
      reason: `Resource '${resourceKey}' is DELEGATED but no external ReBAC evaluator is configured (fail-closed).`,
    }
  }

  try {
    const decision = await params.rebac(checkReq)
    return {
      allowed: decision.allowed,
      lifecycleState: 'DELEGATED',
      passLayer: 'pass2_delegated',
      rebacCalled: true,
      ...(decision.allowed
        ? {}
        : {
            code: 'REBAC_DENIED' as const,
            reason:
              decision.reason ??
              `External ReBAC evaluator denied '${params.action}' on DELEGATED resource '${resourceKey}'.`,
          }),
    }
  } catch (err) {
    return {
      allowed: false,
      lifecycleState: 'DELEGATED',
      passLayer: 'pass2_delegated',
      rebacCalled: true,
      code: 'REBAC_UNAVAILABLE',
      reason: `External ReBAC evaluation failed closed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

// ============================================================================
// 3. Pass-2 Lifecycle FSM AOP Aspect (`AOP_ORDER.PASS2_INSTANCE = 25`)
// ============================================================================

export interface Pass2ResourceDescriptor {
  readonly resourceType: string
  readonly resourceId: string
  readonly action: string
  readonly tenantId?: string | undefined
}

export interface CreatePass2LifecycleAspectOptions<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly store: ResourceLifecyclePolicyStore
  readonly rebac?: InstancePolicyEvaluator | undefined
  readonly registeredPolicyRule?: RegisteredPolicyRule | undefined
  readonly defaultStateWhenMissing?: ResourceLifecycleState | undefined
  readonly defaultTenant?: string | undefined
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
  readonly skip?: ((jp: AopJoinPoint<TInput, TMeta>) => boolean) | undefined
  readonly resolveResource: (
    jp: AopJoinPoint<TInput, TMeta>,
  ) => Pass2ResourceDescriptor | null | undefined
  readonly resolveRoles?: ((jp: AopJoinPoint<TInput, TMeta>) => readonly string[]) | undefined
  readonly onDenied?: ((
    jp: AopJoinPoint<TInput, TMeta>,
    error: Pass2LifecycleError,
  ) => Promise<TResult> | TResult) | undefined
}

/**
 * Pass-2 Unidirectional 3-State Lifecycle FSM & ReBAC Delegation AOP Aspect
 * (`AOP_ORDER.PASS2_INSTANCE = 25`).
 */
export function createPass2LifecycleAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreatePass2LifecycleAspectOptions<TInput, TResult, TMeta>,
): AopAspect<TInput, TResult, TMeta> {
  return {
    id: options.id ?? 'pass2:lifecycle-fsm',
    description: 'Pass 2 3-State Lifecycle FSM (UNREGISTERED/REGISTERED/DELEGATED) & ReBAC guard',
    order: options.order ?? AOP_ORDER.PASS2_INSTANCE,
    failOpen: false,
    ...(options.pointcut ? { pointcut: options.pointcut } : {}),
    async around(jp, proceed) {
      if (options.skip?.(jp)) {
        return proceed()
      }
      const target = options.resolveResource(jp)
      if (!target) {
        return proceed()
      }

      const principalId = jp.principalId ?? ''
      const roles = options.resolveRoles ? options.resolveRoles(jp) : []

      const res = await evaluateLifecyclePass2({
        store: options.store,
        rebac: options.rebac,
        registeredPolicyRule: options.registeredPolicyRule,
        defaultStateWhenMissing: options.defaultStateWhenMissing,
        defaultTenant: options.defaultTenant,
        principalId,
        roles,
        tenantId: target.tenantId ?? jp.tenant,
        surface: jp.surface,
        resourceType: target.resourceType,
        resourceId: target.resourceId,
        action: target.action,
      })

      // Non-circular telemetry attributes (INV-07)
      jp.attributes[AUTHZ_ATTR_PASS_LAYER] = res.passLayer
      jp.attributes[AUTHZ_ATTR_LIFECYCLE_STATE] = res.lifecycleState
      jp.attributes[AUTHZ_ATTR_REBAC_CALLED] = res.rebacCalled

      if (!res.allowed) {
        const code = res.code ?? 'REBAC_DENIED'
        jp.attributes[AUTHZ_ATTR_DENY_REASON] = code
        const err = new Pass2LifecycleError({
          code,
          message: res.reason ?? 'Denied by Pass-2 resource lifecycle policy.',
          lifecycleState: res.lifecycleState,
          rebacCalled: res.rebacCalled,
        })
        if (options.onDenied) return await options.onDenied(jp, err)
        throw err
      }

      return proceed()
    },
  }
}

// ============================================================================
// 4. `#20` Non-Circular Observation Plane (Structural-Zero + Cramér's V)
// ============================================================================

export interface AuthzObservationRecord {
  readonly timestamp: string
  readonly traceId: string
  readonly surface: string
  readonly operation: string
  readonly principalId?: string | undefined
  readonly primaryRole?: string | undefined
  readonly tenant?: string | undefined
  readonly passLayer: AuthzPassLayer
  readonly lifecycleState?: ResourceLifecycleState | undefined
  readonly rebacCalled: boolean
  readonly outcome: 'allow' | 'deny' | 'error'
  readonly denyReason?: string | undefined
  readonly durationMs: number
}

export interface StructuralZeroLeakReport {
  readonly totalObserved: number
  readonly leakCount: number
  readonly leaks: readonly AuthzObservationRecord[]
  readonly healthy: boolean
}

export interface OrthogonalityAnalysisResult {
  readonly status: 'evaluated' | 'insufficient_sample' | 'degenerate_axis'
  readonly sampleSize: number
  readonly rowDimension: string
  readonly colDimension: string
  readonly chiSquared?: number | undefined
  readonly cramersV?: number | undefined
  readonly isOrthogonal?: boolean | undefined
  readonly threshold: number
  readonly reason?: string | undefined
}

const STRUCTURAL_ZERO_NO_REBAC_LAYERS = new Set<AuthzPassLayer>([
  'edge_guard',
  'auth',
  'pass1_bitmap',
  'pass1_matrix',
  'pass2_unregistered',
  'pass2_registered',
])

/**
 * Bounded O(D) Ring-Buffer Observation Plane (`#20` Structural-Zero & Cramér's V Drift Detector).
 */
export class AuthzObservationPlane {
  private readonly buffer: AuthzObservationRecord[] = []
  private readonly capacity: number
  private writeIndex = 0
  private totalRecorded = 0

  constructor(options?: { readonly capacity?: number | undefined }) {
    const cap = options?.capacity ?? 4096
    if (!Number.isInteger(cap) || cap < 1) {
      throw new Error(`AuthzObservationPlane capacity must be positive integer; got '${cap}'.`)
    }
    this.capacity = cap
  }

  record(entry: AuthzObservationRecord): void {
    if (this.buffer.length < this.capacity) {
      this.buffer.push(entry)
    } else {
      this.buffer[this.writeIndex] = entry
    }
    this.writeIndex = (this.writeIndex + 1) % this.capacity
    this.totalRecorded += 1
  }

  snapshot(): readonly AuthzObservationRecord[] {
    if (this.buffer.length < this.capacity) {
      return [...this.buffer]
    }
    return [...this.buffer.slice(this.writeIndex), ...this.buffer.slice(0, this.writeIndex)]
  }

  get size(): number {
    return this.buffer.length
  }

  get totalCount(): number {
    return this.totalRecorded
  }

  clear(): void {
    this.buffer.length = 0
    this.writeIndex = 0
    this.totalRecorded = 0
  }

  /**
   * `#20 Structural-Zero` audit: detects any observation where a zero-RPC layer
   * (`edge_guard`, `pass1_*`, `pass2_unregistered`, `pass2_registered`) leaked a ReBAC call.
   */
  detectStructuralZeroLeaks(): StructuralZeroLeakReport {
    const entries = this.snapshot()
    const leaks = entries.filter(
      (e) => e.rebacCalled && STRUCTURAL_ZERO_NO_REBAC_LAYERS.has(e.passLayer),
    )
    return {
      totalObserved: entries.length,
      leakCount: leaks.length,
      leaks,
      healthy: leaks.length === 0,
    }
  }

  /**
   * Computes Cramér's V (`V = sqrt(chi2 / (n * min(r-1, c-1)))`) between two categorical fields
   * (e.g., `surface` vs `outcome` should be orthogonal `V < 0.3`; `primaryRole` vs `outcome` should
   * show policy correlation `V >= 0.3`).
   */
  analyzeOrthogonality(options: {
    readonly rowDimension: 'surface' | 'primaryRole' | 'tenant' | 'passLayer'
    readonly colDimension?: 'outcome' | 'rebacCalled' | undefined
    readonly minSamples?: number | undefined
    readonly orthogonalThreshold?: number | undefined
  }): OrthogonalityAnalysisResult {
    const colDim = options.colDimension ?? 'outcome'
    const minSamples = options.minSamples ?? 10
    const threshold = options.orthogonalThreshold ?? 0.3
    const entries = this.snapshot()

    if (entries.length < minSamples) {
      return {
        status: 'insufficient_sample',
        sampleSize: entries.length,
        rowDimension: options.rowDimension,
        colDimension: colDim,
        threshold,
        reason: `Need at least ${minSamples} samples; currently ${entries.length}.`,
      }
    }

    const rowSet = new Set<string>()
    const colSet = new Set<string>()
    const counts = new Map<string, number>()

    const getRowVal = (e: AuthzObservationRecord): string => {
      switch (options.rowDimension) {
        case 'surface':
          return e.surface
        case 'primaryRole':
          return e.primaryRole ?? 'none'
        case 'tenant':
          return e.tenant ?? 'default'
        case 'passLayer':
          return e.passLayer
      }
    }
    const getColVal = (e: AuthzObservationRecord): string =>
      colDim === 'rebacCalled' ? String(e.rebacCalled) : e.outcome

    for (const e of entries) {
      const r = getRowVal(e)
      const c = getColVal(e)
      rowSet.add(r)
      colSet.add(c)
      const key = `${r}\0${c}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }

    const rows = [...rowSet]
    const cols = [...colSet]
    if (rows.length < 2 || cols.length < 2) {
      return {
        status: 'degenerate_axis',
        sampleSize: entries.length,
        rowDimension: options.rowDimension,
        colDimension: colDim,
        threshold,
        reason: `Need >= 2 categories on both axes (rows=${rows.length}, cols=${cols.length}).`,
      }
    }

    const n = entries.length
    const rowTotals = new Map<string, number>()
    const colTotals = new Map<string, number>()
    for (const r of rows) {
      let sum = 0
      for (const c of cols) sum += counts.get(`${r}\0${c}`) ?? 0
      rowTotals.set(r, sum)
    }
    for (const c of cols) {
      let sum = 0
      for (const r of rows) sum += counts.get(`${r}\0${c}`) ?? 0
      colTotals.set(c, sum)
    }

    let chi2 = 0
    for (const r of rows) {
      for (const c of cols) {
        const observed = counts.get(`${r}\0${c}`) ?? 0
        const expected = ((rowTotals.get(r) ?? 0) * (colTotals.get(c) ?? 0)) / n
        if (expected > 0) {
          const diff = observed - expected
          chi2 += (diff * diff) / expected
        }
      }
    }

    const denom = n * Math.min(rows.length - 1, cols.length - 1)
    const cramersV = denom > 0 ? Math.sqrt(chi2 / denom) : 0

    return {
      status: 'evaluated',
      sampleSize: n,
      rowDimension: options.rowDimension,
      colDimension: colDim,
      chiSquared: Number(chi2.toFixed(6)),
      cramersV: Number(cramersV.toFixed(6)),
      isOrthogonal: cramersV < threshold,
      threshold,
    }
  }
}

export interface CreateAuthzObservationAspectOptions<
  TInput = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly id?: string | undefined
  readonly order?: number | undefined
  readonly plane: AuthzObservationPlane
  readonly pointcut?: AopPointcut<TInput, TMeta> | undefined
  readonly resolvePrimaryRole?: ((jp: AopJoinPoint<TInput, TMeta>) => string | undefined) | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Non-Circular Authorization Observation AOP Aspect (`AOP_ORDER.OBSERVE = 12`, `failOpen: true`).
 * Wraps the outer authorization pipeline so every early short-circuit (`edge_guard`, `auth`,
 * `pass1_bitmap`, `pass1_matrix`, `pass2_*`, `rate_limit`) and business execution is recorded
 * independently from `rebacCalled` for `#20` Structural-Zero & Cramér's V drift audits.
 */
export function createAuthzObservationAspect<
  TInput = unknown,
  TResult = unknown,
  TMeta extends Record<string, unknown> = Record<string, unknown>,
>(
  options: CreateAuthzObservationAspectOptions<TInput, TMeta>,
): AopAspect<TInput, TResult, TMeta> {
  const nowFn = options.now ?? (() => Date.now())

  return {
    id: options.id ?? 'audit:authz-observation',
    description: 'Non-circular passLayer + rebacCalled #20 Structural-Zero observation plane recorder',
    order: options.order ?? AOP_ORDER.OBSERVE,
    failOpen: true,
    ...(options.pointcut ? { pointcut: options.pointcut } : {}),
    afterFinally(jp, outcome) {
      const rawLayer = jp.attributes[AUTHZ_ATTR_PASS_LAYER]
      const passLayer: AuthzPassLayer =
        rawLayer === 'edge_guard' ||
        rawLayer === 'auth' ||
        rawLayer === 'pass1_bitmap' ||
        rawLayer === 'pass1_matrix' ||
        rawLayer === 'pass2_unregistered' ||
        rawLayer === 'pass2_registered' ||
        rawLayer === 'pass2_delegated'
          ? rawLayer
          : 'auth'
      const rawState = jp.attributes[AUTHZ_ATTR_LIFECYCLE_STATE]
      const lifecycleState: ResourceLifecycleState | undefined =
        rawState === 'UNREGISTERED' || rawState === 'REGISTERED' || rawState === 'DELEGATED'
          ? rawState
          : undefined
      const rebacCalled = jp.attributes[AUTHZ_ATTR_REBAC_CALLED] === true
      const rawDenyReason = jp.attributes[AUTHZ_ATTR_DENY_REASON]
      const denyReason = typeof rawDenyReason === 'string' ? rawDenyReason : undefined

      let recordedOutcome: 'allow' | 'deny' | 'error' = 'allow'
      if (denyReason) {
        recordedOutcome = 'deny'
      } else if (!outcome.ok) {
        recordedOutcome = 'error'
      } else if (outcome.value instanceof Response) {
        if (outcome.value.status === 401 || outcome.value.status === 403 || outcome.value.status === 429) {
          recordedOutcome = 'deny'
        } else if (outcome.value.status >= 500) {
          recordedOutcome = 'error'
        }
      }

      const primaryRole = options.resolvePrimaryRole?.(jp)

      options.plane.record({
        timestamp: new Date(nowFn()).toISOString(),
        traceId: jp.traceId,
        surface: jp.surface,
        operation: jp.operation,
        ...(jp.principalId ? { principalId: jp.principalId } : {}),
        ...(primaryRole ? { primaryRole } : {}),
        ...(jp.tenant ? { tenant: jp.tenant } : {}),
        passLayer,
        ...(lifecycleState ? { lifecycleState } : {}),
        rebacCalled,
        outcome: recordedOutcome,
        ...(denyReason ? { denyReason } : {}),
        durationMs: outcome.durationMs,
      })
    },
  }
}
