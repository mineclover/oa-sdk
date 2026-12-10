// ─── MSW 어댑터 (브라우저 + Node 공용) ───────────────────────────────────────
export { createMswHandlers, createMswMockServer } from './adapters/msw.js'
export type { MswHandlerOptions, MswMockServer } from './adapters/msw.js'
export { createFetchMockHandler } from './adapters/fetch-handler.js'
export type { FetchMockHandler, FetchMockHandlerOptions } from './adapters/fetch-handler.js'

// ─── 코어 (Node 의존성 없음) ──────────────────────────────────────────────────
export { validateRequest, validateRequestSchemas, assertValidRequestSchemas } from './core/request-validator.js'
export { pickResponse } from './core/response-picker.js'
export type { PickedResponse } from './core/response-picker.js'
export type { CallbackObserver, CallbackPostAttempt, CallbackSimulationError, CallbackSimulationErrorCode } from './core/callbacks.js'
export { handleRequest } from './core/handler.js'
export type { HandlerResult } from './core/handler.js'
export { GenerateFolder, generator, generateAlgebra } from './core/generate.js'
export { StreamFolder, streamer, SSE_DONE, formatSseChunk, formatNdjsonLine, isStreamingContentType, generateStreamChunks } from './core/stream.js'
export type { StreamOptions } from './core/stream.js'
export { filterRouteIndex } from './core/route-filter.js'
export type { RouteFilter } from './core/route-filter.js'
export {
  createCoverageTracker,
  createCallbackTracker,
  runScenarioMatrix,
} from './testing.js'
export type {
  CoverageTracker,
  CallbackTracker,
  ScenarioMatrixCase,
  ScenarioMatrixTarget,
  ScenarioMatrixCaseResult,
  ScenarioMatrixTargetResult,
  ScenarioMatrixResult,
} from './testing.js'

// ─── 에러 ─────────────────────────────────────────────────────────────────────
export type { MockErrorCode, MockValidationStage, MockReceivedValueSummary, MockErrorDetail, MockValidationResult, MockErrorResponse } from './errors/types.js'
export { classifyAjvErrors } from './errors/classifier.js'

// ─── parser re-exports (browser-safe, no filesystem deref) ───────────────────
export { derefInternalSpec, foldSchema, SchemaFolder, parseDocument, loadSchema, matchRoute } from '@oa-sdk/parser/browser'
export type { InternalDerefOptions, SchemaAlgebra } from '@oa-sdk/parser/browser'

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

