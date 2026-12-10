// ─── 어댑터 ───────────────────────────────────────────────────────────────────
// The MSW adapter is not re-exported here: `msw` is an optional peer, and this
// entry (which `oa-gen mock` loads) must import without it. MSW users import
// '@oa-sdk/mock-server/adapters/msw' or '@oa-sdk/mock-server/browser', the
// entry points release-policy.json declares under optionalPeerEntryPoints.
export { createNodeMockServer } from './adapters/node-http.js'
export type { NodeMockServer, NodeMockServerOptions, OverrideResponse } from './adapters/node-http.js'
export { createFetchMockHandler } from './adapters/fetch-handler.js'
export type { FetchMockHandler, FetchMockHandlerOptions } from './adapters/fetch-handler.js'

// ─── 스키마 해석 (@oa-sdk/parser re-export) ──────────────────────────────────
export { foldSchema } from '@oa-sdk/parser'
export type { SchemaAlgebra } from '@oa-sdk/parser'
export { SchemaFolder } from '@oa-sdk/parser'
export { DerefFolder, derefSpec } from '@oa-sdk/parser'
export { runPipeline, derefPass, DEFAULT_PASSES } from '@oa-sdk/parser'
export type { SpecPass } from '@oa-sdk/parser'
export { loadSchema, matchRoute } from '@oa-sdk/parser'

// ─── mock-server 고유 ─────────────────────────────────────────────────────────
export { GenerateFolder, generator, generateAlgebra } from './core/generate.js'
export { StreamFolder, streamer, SSE_DONE, formatSseChunk, formatNdjsonLine, isStreamingContentType, generateStreamChunks } from './core/stream.js'
export type { StreamOptions } from './core/stream.js'

export { filterRouteIndex } from './core/route-filter.js'
export type { RouteFilter } from './core/route-filter.js'

export { validateRequest, validateRequestSchemas, assertValidRequestSchemas } from './core/request-validator.js'
export { pickResponse } from './core/response-picker.js'
export type { PickedResponse } from './core/response-picker.js'
export type { CallbackObserver, CallbackPostAttempt, CallbackSimulationError, CallbackSimulationErrorCode } from './core/callbacks.js'
export { handleRequest } from './core/handler.js'
export type { HandlerResult } from './core/handler.js'

// ─── 에러 ─────────────────────────────────────────────────────────────────────
export type { MockErrorCode, MockValidationStage, MockReceivedValueSummary, MockErrorDetail, MockValidationResult, MockErrorResponse } from './errors/types.js'
export { classifyAjvErrors } from './errors/classifier.js'

// ─── 테스트 헬퍼 ──────────────────────────────────────────────────────────────
export {
  createTestClient,
  createCoverageTracker,
  createCallbackTracker,
  runScenarioMatrix,
} from './testing.js'
export type {
  TestClient,
  TestResponse,
  CoverageTracker,
  CallbackTracker,
  ScenarioMatrixCase,
  ScenarioMatrixTarget,
  ScenarioMatrixCaseResult,
  ScenarioMatrixTargetResult,
  ScenarioMatrixResult,
} from './testing.js'

// ─── 플러그인 ─────────────────────────────────────────────────────────────────
export type { MockPlugin, MockPluginContext, MockPluginResponse } from './core/plugin.js'
export { inMemoryStorePlugin } from './plugins/in-memory-store.js'
export type { InMemoryStorePlugin, InMemoryStoreOptions } from './plugins/in-memory-store.js'
export { createScenarioManager } from './plugins/scenario-manager.js'
export type {
  ScenarioManager,
  ScenarioManagerOptions,
  TestScenarioDefinition,
  ScenarioOperationRule,
  ScenarioStepResponse,
} from './plugins/scenario-manager.js'

