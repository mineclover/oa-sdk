import type { MockPlugin, MockPluginContext, MockPluginResponse } from '../core/plugin.js'

export type ScenarioStepResponse =
  | MockPluginResponse
  | ((context: MockPluginContext, callIndex: number) => MockPluginResponse | void)

export interface ScenarioOperationRule {
  /** Match by OpenAPI `operationId`. */
  operationId?: string
  /** Match by HTTP method (case-insensitive, e.g. `"POST"`). */
  method?: string
  /** Match by OpenAPI template path (e.g. `"/api/author/items"`) or concrete URL pathname. */
  path?: string
  /** Optional predicate for payload/header-conditional scenario branching. */
  match?: (context: MockPluginContext) => boolean
  /** Single response (or factory) returned whenever this rule matches. */
  response?: ScenarioStepResponse
  /** Ordered sequence of step responses for stateful multi-step flows (e.g. 422 -> 409 -> 200). */
  sequence?: readonly ScenarioStepResponse[]
  /** When `sequence` is exhausted, repeat the last step instead of falling through (default: `true`). */
  repeatLast?: boolean
  /** When set `true`, explicitly continue to later rules / default mock generator if step returns void. */
  fallthrough?: boolean
}

export interface TestScenarioDefinition {
  id: string
  name?: string
  description?: string
  tags?: readonly string[]
  rules: readonly ScenarioOperationRule[]
}

export interface ScenarioManagerOptions {
  scenarios?: readonly TestScenarioDefinition[] | undefined
  /** Initial active scenario ID, or `null` to disable scenario overrides until `use()` is called. */
  initialScenario?: string | null | undefined
}

export interface ScenarioManager {
  readonly plugin: MockPlugin
  register(scenario: TestScenarioDefinition): void
  list(): TestScenarioDefinition[]
  getActive(): TestScenarioDefinition | null
  use(scenarioId: string | null): void
  reset(): void
  getCallCount(operationKey: string): number
}

function matchesRule(rule: ScenarioOperationRule, context: MockPluginContext): boolean {
  if (rule.operationId !== undefined && context.entry.operationId !== rule.operationId) {
    return false
  }
  if (
    rule.method !== undefined &&
    context.entry.method.toUpperCase() !== rule.method.trim().toUpperCase()
  ) {
    return false
  }
  if (rule.path !== undefined) {
    const reqPathname = (() => {
      try {
        return context.parts.url ? new URL(context.parts.url).pathname : context.entry.openApiPath
      } catch {
        return context.entry.openApiPath
      }
    })()
    if (
      context.entry.openApiPath !== rule.path &&
      reqPathname !== rule.path
    ) {
      return false
    }
  }
  if (rule.match && !rule.match(context)) {
    return false
  }
  return true
}

function resolveStep(
  step: ScenarioStepResponse | undefined,
  context: MockPluginContext,
  callIndex: number,
): MockPluginResponse | void {
  if (!step) return undefined
  if (typeof step === 'function') {
    return step(context, callIndex)
  }
  return step
}

/**
 * Browser-safe declarative test scenario manager implemented as a {@link MockPlugin}.
 * Enables switching named test scenarios (`happy-path`, `validation-422`, `conflict-409`,
 * sequential retries, etc.) at runtime without rebuilding handlers or restarting servers.
 */
export function createScenarioManager(
  options: ScenarioManagerOptions = {},
): ScenarioManager {
  const scenarios = new Map<string, TestScenarioDefinition>()
  for (const s of options.scenarios ?? []) {
    scenarios.set(s.id, s)
  }

  let activeId: string | null =
    options.initialScenario !== undefined
      ? options.initialScenario
      : options.scenarios?.[0]?.id ?? null

  const callCounts = new Map<string, number>()

  const getCounterKey = (scenarioId: string, ruleIndex: number, context: MockPluginContext): string => {
    const op = context.entry.operationId ?? `${context.entry.method.toUpperCase()} ${context.entry.openApiPath}`
    return `${scenarioId}::${ruleIndex}::${op}`
  }

  const plugin: MockPlugin = {
    name: 'scenario-manager',
    onMatch(context) {
      if (!activeId) return undefined
      const scenario = scenarios.get(activeId)
      if (!scenario) return undefined

      for (let i = 0; i < scenario.rules.length; i += 1) {
        const rule = scenario.rules[i]
        if (!rule || !matchesRule(rule, context)) continue

        const key = getCounterKey(scenario.id, i, context)
        const currentCall = callCounts.get(key) ?? 0
        callCounts.set(key, currentCall + 1)

        if (rule.sequence && rule.sequence.length > 0) {
          const stepIndex =
            currentCall < rule.sequence.length
              ? currentCall
              : rule.repeatLast === false
                ? -1
                : rule.sequence.length - 1
          if (stepIndex >= 0) {
            const res = resolveStep(rule.sequence[stepIndex], context, currentCall)
            if (res) return res
          }
          if (rule.fallthrough) continue
          return undefined
        }

        const res = resolveStep(rule.response, context, currentCall)
        if (res) return res
        if (!rule.fallthrough) return undefined
      }

      return undefined
    },
    reset() {
      callCounts.clear()
    },
  }

  return {
    plugin,
    register(scenario) {
      scenarios.set(scenario.id, scenario)
    },
    list() {
      return [...scenarios.values()]
    },
    getActive() {
      return activeId ? scenarios.get(activeId) ?? null : null
    },
    use(scenarioId) {
      if (scenarioId !== null && !scenarios.has(scenarioId)) {
        throw new Error(`Unknown test scenario '${scenarioId}'`)
      }
      activeId = scenarioId
      callCounts.clear()
    },
    reset() {
      callCounts.clear()
    },
    getCallCount(operationKey) {
      let total = 0
      const suffix = `::${operationKey}`
      for (const [k, count] of callCounts.entries()) {
        if (k.endsWith(suffix) || k === operationKey) total += count
      }
      return total
    },
  }
}
