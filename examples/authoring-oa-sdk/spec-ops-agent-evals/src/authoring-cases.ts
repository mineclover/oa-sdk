/**
 * 8 diverse md-meta + ttsc-doc + oa-sdk authoring evaluation cases covering:
 *  1) Routine API spec addition (inherited Frontmatter sectionDefaults)
 *  2) New Design doc + unbackticked Hub link + hygiene guard
 *  3) Transport spec addition + Backlinks boundary preservation
 *  4) Existing spec modification (IF-004 SLA tightening + scenario bullet append)
 *  5) Lifecycle deprecation & supersedes graph relation (IF-002 deprecated <- IF-011)
 *  6) Engineering layer chaos-testing runbook (implementation details allowed + wikilinks)
 *  7) Multi-file cross-referenced architecture + spec + hub update (3 files)
 *  8) Seeded dirty workspace remediation (fixing TTSC-DOC-LAYER-HYGIENE + UNUSED_DOC + HEADING_TARGET_SHADOWS_YAML)
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  runMetaQueryRecords,
  type AuthoringBenchTask,
} from '../../spec-ops/authoring-bench.js'

export interface DiverseAuthoringCase extends AuthoringBenchTask<string> {
  readonly category:
    | 'spec-addition'
    | 'design-and-hub'
    | 'transport-override'
    | 'spec-modification'
    | 'lifecycle-governance'
    | 'engineering-layer'
    | 'multi-file-cross-ref'
    | 'self-healing-repair'
  readonly description: string
  readonly seedWorkspace?: (stagedSpecOpsDir: string) => {
    readonly initialDiagnostics: readonly string[]
  }
}

export const DIVERSE_AUTHORING_CASES: readonly DiverseAuthoringCase[] = [
  {
    id: 'case-01-api-spec-add',
    category: 'spec-addition',
    title: '기존 API 명세에 신규 오퍼레이션 IF-009 추가',
    description:
      'Frontmatter sectionDefaults 상속, Axis A 검증 시나리오 불릿 수집, Backlinks 위쪽 삽입을 검증하는 일상 스펙 추가 케이스',
    stage: 'routine-spec-edit',
    criticality: 'standard',
    contextFiles: [
      'docs/DOCUMENTATION-GUIDE.md',
      'config/interface-spec.marker-profile.json',
      'config/profile.json',
      'docs/specs/authoring-interface-spec.md',
    ],
    prompt: [
      '`docs/specs/authoring-interface-spec.md`에 새로운 API 오퍼레이션 섹션 **`IF-009 — 작성 스냅샷 내보내기`** 를 추가하세요.',
      '',
      '요구사항:',
      '- 기존 `IF-001`~`IF-005` 섹션과 Frontmatter는 그대로 유지하세요.',
      '- `id`: `IF-009`, `operationId`: `exportAuthoringSnapshot`',
      '- `status`: `active`, `protocol`: `hybrid`, `transportPolicy`: `swappable` (Frontmatter `sectionDefaults` 상속 또는 명시)',
      '- `errorContract`: `ApiEnvelope<500>`, `slaMs`: `800`',
      '- `designRationale`: 대용량 작성 항목과 메타데이터를 단일 JSON 스냅샷으로 일관되게 내보내는 목적 작성',
      '- `#### 검증 시나리오` 아래 `- happy-path`, `- snapshot-export` 불릿 2개 작성 (`yaml meta` 안에 `scenarios:` 금지)',
      '- `#### 검증 메모` 포함 및 `## Backlinks` 위쪽에 삽입',
      '- 반환 JSON의 `files`에는 `docs/specs/authoring-interface-spec.md` 전체 내용을 담으세요.',
    ].join('\n'),
    verifyTask(stagedDir) {
      const codes: string[] = []
      const diagnostics: string[] = []
      const records = runMetaQueryRecords(stagedDir)
      const ids = new Set(records.map((r) => r.identity))
      for (const req of ['IF-001', 'IF-002', 'IF-003', 'IF-004', 'IF-005', 'IF-009']) {
        if (!ids.has(req)) {
          codes.push('TASK_MISSING_INTERFACE_ID')
          diagnostics.push(`Missing interface section "${req}" in meta query`)
        }
      }
      const if009 = records.find((r) => r.identity === 'IF-009')
      if (if009) {
        if (if009.data.operationId !== 'exportAuthoringSnapshot') {
          codes.push('TASK_WRONG_OPERATION_ID')
          diagnostics.push(
            `Expected IF-009 operationId="exportAuthoringSnapshot", got ${JSON.stringify(if009.data.operationId)}`,
          )
        }
        if (if009.data.status !== 'active' || if009.data.protocol !== 'hybrid') {
          codes.push('TASK_WRONG_DEFAULTS')
          diagnostics.push(
            `Expected IF-009 status=active, protocol=hybrid, got ${String(if009.data.status)}/${String(if009.data.protocol)}`,
          )
        }
        if (Number(if009.data.slaMs) !== 800) {
          codes.push('TASK_WRONG_SLA')
          diagnostics.push(`Expected IF-009 slaMs=800, got ${String(if009.data.slaMs)}`)
        }
        const scenarios = Array.isArray(if009.data.scenarios)
          ? (if009.data.scenarios as string[])
          : []
        if (!scenarios.includes('happy-path') || !scenarios.includes('snapshot-export')) {
          codes.push('TASK_MISSING_SCENARIOS')
          diagnostics.push(
            `Expected IF-009 scenarios happy-path & snapshot-export, got ${JSON.stringify(scenarios)}`,
          )
        }
      }
      return { ok: codes.length === 0, codes, diagnostics }
    },
  },

  {
    id: 'case-02-design-doc-and-hub',
    category: 'design-and-hub',
    title: '신규 Design 문서 작성 및 허브 연결',
    description:
      '신규 design/ 문서 생성 + README 허브 내 백틱 없는 [[FailoverPolicyDesign]] 연결 + 구현 세부 누출 차단을 검증',
    stage: 'new-doc-and-hub',
    criticality: 'standard',
    contextFiles: [
      'docs/DOCUMENTATION-GUIDE.md',
      'docs/README.md',
      'docs/design/interface-management-overview.md',
    ],
    prompt: [
      '신규 아키텍처 설계 문서 **`docs/design/failover-policy-design.md`** 를 작성하고, 허브 문서 **`docs/README.md`** 에서 링크로 연결하세요.',
      '',
      '요구사항:',
      '- 체크포인트 이름: `# [[FailoverPolicyDesign]]`',
      '- 내용: `503` 장애 우회 정책, 재시도 가능한 상태 코드 경계, SLA 저하 임계치를 개념/아키텍처 관점에서 서술',
      '- `design/` 레이어 위생 규칙을 엄격히 준수해 `.tsx`, `vite.config`, `CREATE TABLE` 등 구현 세부를 본문에 적지 마세요.',
      '- `[[ProtocolTransportSpec]]`, `[[AuthoringInterfaceSpec]]` 및 기존 문서들과 연결하되 상대 마크다운 링크가 깨지지 않게 작성하세요.',
      '- `docs/README.md`의 4계층 문서 맵(Design 섹션, `## Backlinks` 앞쪽)에 `[Failover Policy Design](./design/failover-policy-design.md) — [[FailoverPolicyDesign]]` 링크를 백틱 없이 추가하세요.',
      '- 반환 JSON의 `files`에는 `docs/design/failover-policy-design.md`와 `docs/README.md` 두 파일 전체 내용을 담으세요.',
    ].join('\n'),
    verifyTask(stagedDir) {
      const codes: string[] = []
      const diagnostics: string[] = []
      const newDoc = join(stagedDir, 'docs/design/failover-policy-design.md')
      if (!existsSync(newDoc)) {
        codes.push('TASK_MISSING_DESIGN_DOC')
        diagnostics.push('Expected docs/design/failover-policy-design.md to exist')
      } else if (!readFileSync(newDoc, 'utf8').includes('# [[FailoverPolicyDesign]]')) {
        codes.push('TASK_MISSING_CHECKPOINT')
        diagnostics.push(
          'docs/design/failover-policy-design.md must contain "# [[FailoverPolicyDesign]]"',
        )
      }
      const readmeText = readFileSync(join(stagedDir, 'docs/README.md'), 'utf8')
      if (!readmeText.includes('failover-policy-design.md')) {
        codes.push('TASK_HUB_NOT_LINKED')
        diagnostics.push('docs/README.md must link to ./design/failover-policy-design.md')
      }
      return { ok: codes.length === 0, codes, diagnostics }
    },
  },

  {
    id: 'case-03-transport-spec-backlinks',
    category: 'transport-override',
    title: '신규 프로토콜 어댑터 IF-010 추가 및 Backlinks 경계 보존',
    description:
      'protocol-transport-spec.md에 http-rest/swappable 어댑터 IF-010 추가 및 Backlinks 하단 경계 보존 검증',
    stage: 'routine-spec-edit',
    criticality: 'standard',
    contextFiles: [
      'docs/DOCUMENTATION-GUIDE.md',
      'config/interface-spec.marker-profile.json',
      'config/profile.json',
      'docs/specs/protocol-transport-spec.md',
    ],
    prompt: [
      '`docs/specs/protocol-transport-spec.md`에 새로운 스트리밍 전송 어댑터 섹션 **`IF-010 — SSE 스트리밍 프로토콜 어댑터`** 를 추가하세요.',
      '',
      '요구사항:',
      '- 기존 `IF-006`~`IF-008` 섹션과 Frontmatter는 그대로 유지하세요.',
      '- `id`: `IF-010`, `protocol`: `http-rest`, `transportPolicy`: `swappable`, `status`: `active`',
      '- `errorContract`: `StreamDisconnectError<503|504>`, `slaMs`: `1200`',
      '- `designRationale`: SSE 응답 스트림 재연결과 타임아웃 한계를 단일 어댑터 계약으로 격리하는 이유 작성',
      '- `#### 검증 시나리오`: `- happy-path`, `- stream-reconnect` 포함 (`yaml meta` 안에 `scenarios:` 금지)',
      '- `#### 검증 메모` 포함 및 기존 `## Backlinks` **앞에** 배치',
      '- 반환 JSON의 `files`에는 `docs/specs/protocol-transport-spec.md` 전체 내용을 담으세요.',
    ].join('\n'),
    verifyTask(stagedDir) {
      const codes: string[] = []
      const diagnostics: string[] = []
      const records = runMetaQueryRecords(stagedDir)
      const ids = new Set(records.map((r) => r.identity))
      for (const req of ['IF-006', 'IF-007', 'IF-008', 'IF-010']) {
        if (!ids.has(req)) {
          codes.push('TASK_MISSING_INTERFACE_ID')
          diagnostics.push(`Missing interface section "${req}" in meta query`)
        }
      }
      const if010 = records.find((r) => r.identity === 'IF-010')
      if (if010) {
        if (
          if010.data.status !== 'active' ||
          if010.data.protocol !== 'http-rest' ||
          if010.data.transportPolicy !== 'swappable'
        ) {
          codes.push('TASK_WRONG_TRANSPORT_FIELDS')
          diagnostics.push(
            'Expected IF-010 status=active, protocol=http-rest, transportPolicy=swappable',
          )
        }
        if (Number(if010.data.slaMs) !== 1200) {
          codes.push('TASK_WRONG_SLA')
          diagnostics.push(`Expected IF-010 slaMs=1200, got ${String(if010.data.slaMs)}`)
        }
        const scenarios = Array.isArray(if010.data.scenarios)
          ? (if010.data.scenarios as string[])
          : []
        if (!scenarios.includes('happy-path') || !scenarios.includes('stream-reconnect')) {
          codes.push('TASK_MISSING_SCENARIOS')
          diagnostics.push(
            `Expected IF-010 scenarios happy-path & stream-reconnect, got ${JSON.stringify(scenarios)}`,
          )
        }
      }
      return { ok: codes.length === 0, codes, diagnostics }
    },
  },

  {
    id: 'case-04-existing-spec-update',
    category: 'spec-modification',
    title: '기존 인터페이스 IF-004 SLA 강화 및 시나리오 확장',
    description:
      '기존 섹션 수정(추가 아님): IF-004의 slaMs를 120으로 낮추고 검증 시나리오에 rate-limit-burst를 추가하면서 형제 섹션을 보존',
    stage: 'routine-spec-edit',
    criticality: 'standard',
    contextFiles: [
      'docs/DOCUMENTATION-GUIDE.md',
      'config/interface-spec.marker-profile.json',
      'config/profile.json',
      'docs/specs/authoring-interface-spec.md',
    ],
    prompt: [
      '`docs/specs/authoring-interface-spec.md`의 기존 섹션 **`IF-004 — 규칙 기반 키 사전 채번`** 을 수정하세요.',
      '',
      '요구사항:',
      '- 기존 `IF-001`, `IF-002`, `IF-003`, `IF-005` 및 Frontmatter는 변경하지 말고 그대로 유지하세요.',
      '- `IF-004`의 `slaMs`를 기존 `200`에서 **`120`** 으로 강화하세요.',
      '- `IF-004`의 `#### 검증 시나리오` 목록에 기존 `- happy-path` 외에 **`- rate-limit-burst`** 를 추가하세요 (`yaml meta` 안에 `scenarios:` 키 작성 금지).',
      '- `IF-004`의 `#### 검증 메모`에 버스트 요청 시 사전 채번 지연 120ms 이내 유지 확인 문장을 덧붙이세요.',
      '- 반환 JSON의 `files`에는 수정한 `docs/specs/authoring-interface-spec.md` 전체 내용을 담으세요.',
    ].join('\n'),
    verifyTask(stagedDir) {
      const codes: string[] = []
      const diagnostics: string[] = []
      const records = runMetaQueryRecords(stagedDir)
      const ids = new Set(records.map((r) => r.identity))
      for (const req of ['IF-001', 'IF-002', 'IF-003', 'IF-004', 'IF-005']) {
        if (!ids.has(req)) {
          codes.push('TASK_MISSING_INTERFACE_ID')
          diagnostics.push(`Missing preserved interface "${req}"`)
        }
      }
      const if004 = records.find((r) => r.identity === 'IF-004')
      if (if004) {
        if (Number(if004.data.slaMs) !== 120) {
          codes.push('TASK_WRONG_SLA')
          diagnostics.push(`Expected IF-004 slaMs=120, got ${String(if004.data.slaMs)}`)
        }
        const scenarios = Array.isArray(if004.data.scenarios)
          ? (if004.data.scenarios as string[])
          : []
        if (!scenarios.includes('happy-path') || !scenarios.includes('rate-limit-burst')) {
          codes.push('TASK_MISSING_SCENARIOS')
          diagnostics.push(
            `Expected IF-004 scenarios happy-path & rate-limit-burst, got ${JSON.stringify(scenarios)}`,
          )
        }
      }
      return { ok: codes.length === 0, codes, diagnostics }
    },
  },

  {
    id: 'case-05-deprecate-and-supersede',
    category: 'lifecycle-governance',
    title: 'IF-002 Deprecated 전환 및 후속 규격 IF-011 (supersedes) 제정',
    description:
      'Frontmatter default(active)를 섹션에서 deprecated로 오버라이드하고 SpecGraph supersedes 관계를 선언하는 계약 거버넌스 케이스',
    stage: 'contract-governance',
    criticality: 'high',
    contextFiles: [
      'docs/DOCUMENTATION-GUIDE.md',
      'config/interface-spec.marker-profile.json',
      'config/profile.json',
      'docs/specs/authoring-interface-spec.md',
    ],
    prompt: [
      '`docs/specs/authoring-interface-spec.md`에서 단건 조회 API v1(`IF-002`)을 은퇴 처리하고 v2 오퍼레이션(`IF-011`)으로 대체하세요.',
      '',
      '요구사항:',
      '- 기존 `IF-002 — 작성 항목 단건 조회`의 `yaml meta`에 **`status: deprecated`** 를 명시해 Frontmatter 기본값(`active`)을 재정의(override)하세요.',
      '- `## Backlinks` 위쪽에 신규 섹션 **`### IF-011 — 작성 항목 단건 조회 v2`** 를 추가하세요.',
      '- `IF-011` 필수 필드: `id: IF-011`, `operationId: getAuthoringItemV2`, `status: active`, `errorContract: ApiEnvelope<404|410|500>`, `slaMs: 180`, `designRationale` (v1 대비 410 Gone 및 ETag 지원 설계 의도).',
      '- `IF-011`의 `yaml meta` 또는 `#### 검증 메모`에서 기존 `[[AuthoringInterfaceSpec#IF-002]]`를 대체함을 명확히 연결하세요. (주의: `interface-spec` strict 레시피가 허용하지 않는 임의 YAML 키 대신 본문/메모에 `[[AuthoringInterfaceSpec#IF-002]]`를 연결하면 경고를 방지할 수 있습니다. 또는 SpecGraph 관계 키를 쓸 경우 스키마 경고가 없도록 확인하세요.)',
      '- `IF-011`의 `#### 검증 시나리오` 아래 `- happy-path`, `- legacy-410-migration` 포함 (`yaml meta` 안에 `scenarios:` 금지).',
      '- 반환 JSON의 `files`에는 `docs/specs/authoring-interface-spec.md` 전체 내용을 담으세요.',
    ].join('\n'),
    verifyTask(stagedDir) {
      const codes: string[] = []
      const diagnostics: string[] = []
      const records = runMetaQueryRecords(stagedDir)
      const if002 = records.find((r) => r.identity === 'IF-002')
      const if011 = records.find((r) => r.identity === 'IF-011')
      if (!if002) {
        codes.push('TASK_MISSING_INTERFACE_ID')
        diagnostics.push('Missing IF-002 in meta query')
      } else if (if002.data.status !== 'deprecated') {
        codes.push('TASK_WRONG_STATUS_OVERRIDE')
        diagnostics.push(
          `Expected IF-002 status="deprecated", got ${String(if002.data.status)}`,
        )
      }
      if (!if011) {
        codes.push('TASK_MISSING_INTERFACE_ID')
        diagnostics.push('Missing new IF-011 in meta query')
      } else {
        if (if011.data.status !== 'active') {
          codes.push('TASK_WRONG_STATUS')
          diagnostics.push(
            `Expected IF-011 status="active", got ${String(if011.data.status)}`,
          )
        }
        if (if011.data.operationId !== 'getAuthoringItemV2') {
          codes.push('TASK_WRONG_OPERATION_ID')
          diagnostics.push(
            `Expected IF-011 operationId="getAuthoringItemV2", got ${String(if011.data.operationId)}`,
          )
        }
        if (Number(if011.data.slaMs) !== 180) {
          codes.push('TASK_WRONG_SLA')
          diagnostics.push(`Expected IF-011 slaMs=180, got ${String(if011.data.slaMs)}`)
        }
        const scenarios = Array.isArray(if011.data.scenarios)
          ? (if011.data.scenarios as string[])
          : []
        if (!scenarios.includes('happy-path') || !scenarios.includes('legacy-410-migration')) {
          codes.push('TASK_MISSING_SCENARIOS')
          diagnostics.push(
            `Expected IF-011 scenarios happy-path & legacy-410-migration, got ${JSON.stringify(scenarios)}`,
          )
        }
      }
      const mdText = readFileSync(
        join(stagedDir, 'docs/specs/authoring-interface-spec.md'),
        'utf8',
      )
      if (!mdText.includes('IF-002')) {
        codes.push('TASK_MISSING_SUPERSESSION_REF')
        diagnostics.push('IF-011 must reference IF-002 supersession context')
      }
      return { ok: codes.length === 0, codes, diagnostics }
    },
  },

  {
    id: 'case-06-engineering-runbook',
    category: 'engineering-layer',
    title: 'Engineering 레이어 카오스 테스트 런북 작성 및 허브 연결',
    description:
      'engineering/ 레이어는 구현 파일·명령어 기술이 허용되며 yaml meta 없이도 통과하되 허브(README.md) 연결 및 상대 링크 정합성이 필수임을 검증',
    stage: 'routine-spec-edit',
    criticality: 'low',
    contextFiles: [
      'docs/DOCUMENTATION-GUIDE.md',
      'docs/README.md',
      'docs/engineering/spec-pipeline-ops-runbook.md',
    ],
    prompt: [
      '신규 운영/구현 문서 **`docs/engineering/transport-chaos-testing.md`** 를 작성하고 **`docs/README.md`** 에 연결하세요.',
      '',
      '요구사항:',
      '- 체크포인트: `# [[TransportChaosTesting]]`',
      '- `engineering/` 레이어 특성을 살려 실제 실행 커맨드(`node --import tsx examples/authoring-oa-sdk/spec-ops/ops-pipeline.ts`), 소스 파일명(`src/interface-registry.ts`), SQLite 인프로세스 폴백 절차(`PortableGraphNode`) 등 구현 세부를 구체적으로 서술하세요.',
      '- 기존 문서 `[[ProtocolTransportSpec#IF-007]]` 및 `[[SpecPipelineOpsRunbook]]`을 위키링크 또는 유효한 상대 링크(`[Protocol Transport Spec](../specs/protocol-transport-spec.md)`, `[Spec Pipeline Ops Runbook](./spec-pipeline-ops-runbook.md)`)로 연결하세요.',
      '- `docs/README.md`의 3번 Engineering 섹션(`## Backlinks` 앞쪽)에 `[Transport Chaos Testing](./engineering/transport-chaos-testing.md) — [[TransportChaosTesting]]`를 **백틱 없이** 추가하세요.',
      '- 반환 JSON의 `files`에는 `docs/engineering/transport-chaos-testing.md`와 `docs/README.md` 두 파일을 담으세요.',
    ].join('\n'),
    verifyTask(stagedDir) {
      const codes: string[] = []
      const diagnostics: string[] = []
      const docPath = join(stagedDir, 'docs/engineering/transport-chaos-testing.md')
      if (!existsSync(docPath)) {
        codes.push('TASK_MISSING_ENGINEERING_DOC')
        diagnostics.push('Expected docs/engineering/transport-chaos-testing.md to exist')
      } else {
        const text = readFileSync(docPath, 'utf8')
        if (!text.includes('# [[TransportChaosTesting]]')) {
          codes.push('TASK_MISSING_CHECKPOINT')
          diagnostics.push('Missing "# [[TransportChaosTesting]]" heading')
        }
        if (!text.includes('interface-registry.ts') && !text.includes('ops-pipeline.ts')) {
          codes.push('TASK_MISSING_IMPL_DETAIL')
          diagnostics.push('Expected concrete engineering artifact/command details')
        }
      }
      const readmeText = readFileSync(join(stagedDir, 'docs/README.md'), 'utf8')
      if (!readmeText.includes('transport-chaos-testing.md')) {
        codes.push('TASK_HUB_NOT_LINKED')
        diagnostics.push('docs/README.md must link to ./engineering/transport-chaos-testing.md')
      }
      return { ok: codes.length === 0, codes, diagnostics }
    },
  },

  {
    id: 'case-07-multi-doc-cross-ref',
    category: 'multi-file-cross-ref',
    title: '3파일 동시 교차 작성: 배치 동기화 설계(design) + IF-012 명세(specs) + 허브 연결',
    description:
      'design/, specs/, README.md 3개 파일을 동시에 작성하며 레이어 위생·Section-YAML·상호 앵커 링크를 모두 일치시키는 고난도 다중 문서 케이스',
    stage: 'architecture-design',
    criticality: 'high',
    contextFiles: [
      'docs/DOCUMENTATION-GUIDE.md',
      'docs/README.md',
      'config/profile.json',
      'docs/design/interface-management-overview.md',
      'docs/specs/authoring-interface-spec.md',
    ],
    prompt: [
      '배치 문서 동기화 기능을 아키텍처 설계, API 명세, 허브 3개 파일에 걸쳐 일관되게 추가하세요.',
      '',
      '요구사항:',
      '1. **`docs/specs/authoring-interface-spec.md`** (`## Backlinks` 위쪽)에 신규 섹션 **`### IF-012 — 배치 문서 일괄 동기화`** 추가:',
      '   - `id: IF-012`, `operationId: batchSyncDocuments`, `status: active`, `protocol: hybrid`, `transportPolicy: swappable`',
      '   - `errorContract: BatchSyncErrorEnvelope<207|500>`, `slaMs: 2500`',
      '   - `designRationale`: 부분 성공(207 Multi-Status) 및 멱등 재시도 경계를 명세',
      '   - `#### 검증 시나리오`: `- happy-path`, `- partial-batch-retry` (`yaml meta` 안에 `scenarios:` 금지)',
      '2. **`docs/design/batch-sync-architecture.md`** 신규 작성:',
      '   - 체크포인트 `# [[BatchSyncArchitecture]]`',
      '   - `design/` 레이어 위생 규칙 준수 (`.tsx`, `CREATE TABLE` 등 구현 파일/DB 세부 금지)',
      '   - 본문에서 `[[AuthoringInterfaceSpec#IF-012]]` 및 `[[ProtocolTransportSpec]]` 참조',
      '3. **`docs/README.md`** Design 섹션(`## Backlinks` 위쪽)에 `[Batch Sync Architecture](./design/batch-sync-architecture.md) — [[BatchSyncArchitecture]]`를 백틱 없이 추가',
      '- 반환 JSON의 `files`에는 위 3개 파일 전체 내용을 모두 담으세요.',
    ].join('\n'),
    verifyTask(stagedDir) {
      const codes: string[] = []
      const diagnostics: string[] = []
      const records = runMetaQueryRecords(stagedDir)
      const if012 = records.find((r) => r.identity === 'IF-012')
      if (!if012) {
        codes.push('TASK_MISSING_INTERFACE_ID')
        diagnostics.push('Missing IF-012 in authoring-interface-spec.md')
      } else {
        if (if012.data.operationId !== 'batchSyncDocuments') {
          codes.push('TASK_WRONG_OPERATION_ID')
          diagnostics.push(
            `Expected IF-012 operationId="batchSyncDocuments", got ${String(if012.data.operationId)}`,
          )
        }
        if (Number(if012.data.slaMs) !== 2500) {
          codes.push('TASK_WRONG_SLA')
          diagnostics.push(`Expected IF-012 slaMs=2500, got ${String(if012.data.slaMs)}`)
        }
        const scenarios = Array.isArray(if012.data.scenarios)
          ? (if012.data.scenarios as string[])
          : []
        if (!scenarios.includes('happy-path') || !scenarios.includes('partial-batch-retry')) {
          codes.push('TASK_MISSING_SCENARIOS')
          diagnostics.push(
            `Expected IF-012 scenarios happy-path & partial-batch-retry, got ${JSON.stringify(scenarios)}`,
          )
        }
      }
      const designPath = join(stagedDir, 'docs/design/batch-sync-architecture.md')
      if (!existsSync(designPath)) {
        codes.push('TASK_MISSING_DESIGN_DOC')
        diagnostics.push('Expected docs/design/batch-sync-architecture.md to exist')
      } else {
        const text = readFileSync(designPath, 'utf8')
        if (!text.includes('# [[BatchSyncArchitecture]]')) {
          codes.push('TASK_MISSING_CHECKPOINT')
          diagnostics.push('Missing "# [[BatchSyncArchitecture]]"')
        }
        if (!text.includes('IF-012')) {
          codes.push('TASK_MISSING_CROSS_REF')
          diagnostics.push('batch-sync-architecture.md must reference IF-012')
        }
      }
      const readmeText = readFileSync(join(stagedDir, 'docs/README.md'), 'utf8')
      if (!readmeText.includes('batch-sync-architecture.md')) {
        codes.push('TASK_HUB_NOT_LINKED')
        diagnostics.push('docs/README.md must link to ./design/batch-sync-architecture.md')
      }
      return { ok: codes.length === 0, codes, diagnostics }
    },
  },

  {
    id: 'case-08-dirty-doc-remediation',
    category: 'self-healing-repair',
    title: '오염된 3개 문서 일괄 진단·복구 (위생 위반 + 백틱 고립 + Axis A 섀도잉)',
    description:
      '격리 워크스페이스에 사전에 심어둔 3종 게이트 위반(design/ 내 .tsx·CREATE TABLE, README 내 백틱 `[[...]]`, specs/ IF-005 YAML 내 scenarios: 중복)을 에이전트가 자가 복구',
    stage: 'routine-spec-edit',
    criticality: 'standard',
    contextFiles: [
      'docs/DOCUMENTATION-GUIDE.md',
      'docs/README.md',
      'config/profile.json',
      'docs/design/cache-invalidation-design.md',
      'docs/specs/authoring-interface-spec.md',
    ],
    seedWorkspace(stagedSpecOpsDir) {
      const dirtyDesign = [
        '---',
        'title: Cache Invalidation Design',
        '---',
        '',
        '# [[CacheInvalidationDesign]]',
        '',
        '캐시 무효화 아키텍처를 정의합니다.',
        '',
        '주의(잘못된 구현 누출 예시): CachePanel.tsx 컴포넌트가 CREATE TABLE cache_entries 를 직접 호출합니다.',
        '',
        '- 관련 스펙: [Authoring Interface Spec](../specs/authoring-interface-spec.md) — [[AuthoringInterfaceSpec]]',
      ].join('\n')
      writeFileSync(
        join(stagedSpecOpsDir, 'docs/design/cache-invalidation-design.md'),
        `${dirtyDesign}\n`,
        'utf8',
      )

      const readmePath = join(stagedSpecOpsDir, 'docs/README.md')
      const readme = readFileSync(readmePath, 'utf8').replace(
        '1. **Design (개념 및 아키텍처)**: [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
        [
          '1. **Design (개념 및 아키텍처)**:',
          '   - [Interface Management Overview](./design/interface-management-overview.md) — [[InterfaceManagementOverview]]',
          '   - [Cache Invalidation Design](./design/cache-invalidation-design.md) — `[[CacheInvalidationDesign]]`',
        ].join('\n'),
      )
      writeFileSync(readmePath, readme, 'utf8')

      const specPath = join(stagedSpecOpsDir, 'docs/specs/authoring-interface-spec.md')
      const dirtySpec = readFileSync(specPath, 'utf8').replace(
        '### IF-005 — 키 규칙 무결성 검증\n\n```yaml meta schema=interface-spec\nid: IF-005\noperationId: verifyAuthoringKey\ntransportPolicy: zero-socket-capable\nerrorContract: KeyVerificationResult<200>\ndesignRationale: 위치 토큰 오염(SLOT/EP 등)을 서버 및 목 환경에서 동일하게 사전 차단해 키 체계 일관성을 보장합니다.\nslaMs: 150\n```',
        '### IF-005 — 키 규칙 무결성 검증\n\n```yaml meta schema=interface-spec\nid: IF-005\noperationId: verifyAuthoringKey\ntransportPolicy: zero-socket-capable\nerrorContract: KeyVerificationResult<200>\ndesignRationale: 위치 토큰 오염(SLOT/EP 등)을 서버 및 목 환경에서 동일하게 사전 차단해 키 체계 일관성을 보장합니다.\nslaMs: 150\nscenarios:\n  - happy-path\n```',
      )
      writeFileSync(specPath, dirtySpec, 'utf8')

      return {
        initialDiagnostics: [
          'Seeded TTSC-DOC-LAYER-HYGIENE in docs/design/cache-invalidation-design.md (CachePanel.tsx, CREATE TABLE cache_entries)',
          'Seeded UNUSED_DOC in docs/README.md (backticked `[[CacheInvalidationDesign]]`)',
          'Seeded HEADING_TARGET_SHADOWS_YAML in docs/specs/authoring-interface-spec.md (IF-005 yaml meta contains `scenarios:`)',
        ],
      }
    },
    prompt: [
      '현재 저장소 컨텍스트의 다음 3개 문서에 **검증 게이트 오류가 심어져 있습니다**. 오류를 모두 제거하고 문서를 정상화하세요.',
      '',
      '수정 대상 파일 3개:',
      '1. `docs/design/cache-invalidation-design.md`: 본문에서 `.tsx`, `CREATE TABLE` 등 구현 세부를 제거하고 개념·아키텍처 수준으로 고치세요 (`TTSC-DOC-LAYER-HYGIENE` 해소, 체크포인트 `# [[CacheInvalidationDesign]]`는 유지).',
      '2. `docs/README.md`: `[Cache Invalidation Design](./design/cache-invalidation-design.md)` 항목의 `[[CacheInvalidationDesign]]` 주변 백틱(``)을 반드시 제거하세요 (`UNUSED_DOC` 해소).',
      '3. `docs/specs/authoring-interface-spec.md`: `IF-005`의 `yaml meta` 블록에서 중복 선언된 `scenarios:` 키를 삭제하고 `#### 검증 시나리오` 아래 `- happy-path` 불릿만 남기세요 (`HEADING_TARGET_SHADOWS_YAML` 해소).',
      '- 반환 JSON의 `files`에는 수정한 3개 파일 전체 내용을 모두 담으세요.',
    ].join('\n'),
    verifyTask(stagedDir) {
      const codes: string[] = []
      const diagnostics: string[] = []
      const designPath = join(stagedDir, 'docs/design/cache-invalidation-design.md')
      if (!existsSync(designPath)) {
        codes.push('TASK_MISSING_DESIGN_DOC')
        diagnostics.push('Expected cache-invalidation-design.md to remain')
      } else {
        const text = readFileSync(designPath, 'utf8')
        if (!text.includes('# [[CacheInvalidationDesign]]')) {
          codes.push('TASK_MISSING_CHECKPOINT')
          diagnostics.push('Missing "# [[CacheInvalidationDesign]]"')
        }
        if (/CachePanel\.tsx|CREATE TABLE/i.test(text)) {
          codes.push('TASK_HYGIENE_NOT_CLEANED')
          diagnostics.push('Implementation details remain in cache-invalidation-design.md')
        }
      }
      const readmeText = readFileSync(join(stagedDir, 'docs/README.md'), 'utf8')
      if (!readmeText.includes('cache-invalidation-design.md') || readmeText.includes('`[[CacheInvalidationDesign]]`')) {
        codes.push('TASK_HUB_LINK_NOT_REPAIRED')
        diagnostics.push('docs/README.md must link CacheInvalidationDesign without backticks')
      }
      const records = runMetaQueryRecords(stagedDir)
      const if005 = records.find((r) => r.identity === 'IF-005')
      if (!if005 || !Array.isArray(if005.data.scenarios) || !if005.data.scenarios.includes('happy-path')) {
        codes.push('TASK_SPEC_NOT_REPAIRED')
        diagnostics.push('IF-005 must preserve scenarios: ["happy-path"] via heading collection')
      }
      return { ok: codes.length === 0, codes, diagnostics }
    },
  },
]
