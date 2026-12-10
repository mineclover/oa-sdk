/**
 * End-to-end verification of the unified spec-ops pipeline.
 *
 * @doc [[AuthoringInterfaceSpec#IF-001]]
 * @doc [[AuthoringInterfaceSpec#IF-002]]
 * @doc [[AuthoringInterfaceSpec#IF-003]]
 * @doc [[AuthoringInterfaceSpec#IF-004]]
 * @doc [[AuthoringInterfaceSpec#IF-005]]
 * @doc [[ProtocolTransportSpec#IF-006]]
 * @doc [[ProtocolTransportSpec#IF-007]]
 * @doc [[ProtocolTransportSpec#IF-008]]
 */
import { describe, expect, it } from 'vitest'
import { runSpecOpsPipeline } from '../../examples/authoring-oa-sdk/spec-ops/ops-pipeline.js'

describe('Unified ttsc-doc + oa-sdk + md-meta-core Spec Ops Pipeline', () => {
  it('passes all 5 operational stages end-to-end with 3-protocol hot-swap, 503 failover, and 422 feedback recovery', async () => {
    const report = await runSpecOpsPipeline()

    expect(report.ok).toBe(true)

    expect(report.stage1).toEqual({
      ok: true,
      markerProfileValid: true,
      markerIssueCount: 0,
      recipeDriftAligned: true,
      recipeDriftIssues: 0,
      domainProfileStrictOk: true,
      syncMarkerClean: true,
    })

    expect(report.stage2.ok).toBe(true)
    expect(report.stage2.brokenLinks).toBe(0)
    expect(report.stage2.designLeaks).toBe(0)
    expect(report.stage2.mdMetaRecordCount).toBe(8)
    expect(report.stage2.ttscDocSyncOk).toBe(true)
    expect(report.stage2.ttscDocAuditOk).toBe(true)
    expect(report.stage2.ttscSectionMetaCount).toBe(8)
    expect(report.stage2.activeSpecs).toBe(8)
    expect(report.stage2.verifiedActiveSpecs).toBe(8)

    expect(report.stage3.ok).toBe(true)
    expect(report.stage3.aligned).toBe(true)
    expect(report.stage3.openApiOperations).toEqual([
      'allocateAuthoringKey',
      'getAuthoringCatalog',
      'getAuthoringItem',
      'saveAuthoringItem',
      'verifyAuthoringKey',
    ])
    expect(report.stage3.mdSpecOperations).toEqual(report.stage3.openApiOperations)
    expect(report.stage3.registryOperations).toEqual(report.stage3.openApiOperations)

    expect(report.stage4.ok).toBe(true)
    expect(report.stage4.swappedTransports).toEqual([
      'mock-memory',
      'bun-graph-db-in-process',
      'http-live',
    ])
    expect(report.stage4.failoverRecovered).toBe(true)
    expect(report.stage4.failedOverFrom).toBe('mock-faulty')
    expect(report.stage4.validation422IssueFields).toContain('attributes.kind')
    expect(report.stage4.recoveredCodeAfter422).toBe('NOTE-0002')
    expect(report.stage4.healthSummary.slaBreaches).toBe(0)
    expect(report.stage4.healthSummary.failovers).toBe(1)

    expect(report.stage5).toEqual({
      ok: true,
      metaCheckValid: true,
      hybridMatchCount: 5,
      slaMaxMs: 1000,
      axisAGuardBlockedCode: 'FIELD_OWNED_BY_HEADING',
      axisARouteDryRunPassed: true,
    })
  }, 60_000)
})
