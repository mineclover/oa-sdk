/**
 * Upstream Mastra Multi-Stage DAG Compiler & Runtime Facade (`compileProcedureToMastraWorkflow`).
 *
 * Preserves 100% of public exports while delegating schemas, stage executors,
 * and workflow runtime implementation to modular internal units:
 *   - `./dag-schemas.ts`
 *   - `./dag-stage-executors.ts`
 *   - `./dag-runtime.ts`
 */

export {
  compileProcedureToMastraWorkflow,
  createProcedureDagRuntime,
  ProcedureDagRuntime,
} from './dag-runtime.js'
export {
  CorrelationEnvelopeZodSchema,
  type DagRuntimeServices,
  type DagStageSummary,
  DagStageSummaryZodSchema,
  type DagToken,
  DagTokenSchema,
  type ManagedProcedureDagRun,
  type ProcedureDagFinalResult,
  ProcedureDagFinalResultZodSchema,
  type ProcedureDagRuntimeConfig,
  type ProcedureDagState,
  ProcedureDagStateSchema,
  type ResumeProcedureDagServiceOverrides,
  SectionSealSummaryZodSchema,
  type StartProcedureDagRequest,
} from './dag-schemas.js'
