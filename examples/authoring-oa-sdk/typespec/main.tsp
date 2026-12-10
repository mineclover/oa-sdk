import "@typespec/http";
import "@typespec/openapi";

using Http;
using OpenAPI;

@server("http://127.0.0.1:8415", "Bun Graph DB Demo / Local Authoring Server")
@server("http://mock.local", "In-memory @oa-sdk/mock-server")
@service(#{ title: "Authoring Workbench API" })
@info(#{ version: "1.0.0" })
@tagMetadata("authoring", #{ description: "문서 · 노트 작성 워크벤치 API (/api/author/*)" })
namespace AuthoringWorkbenchApi;

model AuthoringColumnOption {
  id: string;
  label: string;
  code?: string;
}

model AuthoringColumnSpec {
  identifier: string;
  name: string;
  description?: string | null;
  role?: string;
  isRequired: boolean;
  defaultValue?: unknown;
  enumValues?: string[];
  referenceTarget?: string;
  referenceOptions?: AuthoringColumnOption[];
  isKeyField: boolean;
}

model AuthoringKeyRuleInfo {
  ruleCode: string;
  archetype: string;
  prefix: string;
  targetField: string;
  checkDigit: string;
}

model AuthoringTableSpec {
  id: string;
  identifier: string;
  description?: string | null;
  keyRule?: AuthoringKeyRuleInfo;
  columns: AuthoringColumnSpec[];
  itemCount: int32;
}

model AuthoringLinkInfo {
  localPath?: string;
  googleDocUrl?: string;
  googleDocTitle?: string;
  spreadsheetUrl?: string;
}

model AuthoringItemSummary {
  id: string;
  tableId: string;
  tableIdentifier: string;
  code: string;
  title: string;
  summary: string;
  attributes: Record<unknown>;
  links: AuthoringLinkInfo;
  createdAt: string;
  updatedAt: string;
}

model AuthoringItemDetail {
  id: string;
  tableId: string;
  tableIdentifier: string;
  code: string;
  title: string;
  summary: string;
  markdownBody: string;
  attributes: Record<unknown>;
  links: AuthoringLinkInfo;
  createdAt: string;
  updatedAt: string;
}

model AuthoringSyncCapabilities {
  canWriteMarkdownFiles: boolean;
  canExportXlsx: boolean;
  canSyncGoogleSheets: boolean;
  defaultSpreadsheetId?: string;
}

model AuthoringCatalogData {
  tables: AuthoringTableSpec[];
  items: AuthoringItemSummary[];
  syncCapabilities: AuthoringSyncCapabilities;
}

@example(#{
  success: true,
  data: #{
    tables: #[
      #{
        id: "tbl-atomic-notes",
        identifier: "atomic_notes",
        description: "원자 메모 카드",
        keyRule: #{
          ruleCode: "ATOMIC_NOTE",
          archetype: "ATOMIC",
          prefix: "NOTE",
          targetField: "note_code",
          checkDigit: "NONE",
        },
        columns: #[],
        itemCount: 0,
      }
    ],
    items: #[],
    syncCapabilities: #{
      canWriteMarkdownFiles: false,
      canExportXlsx: false,
      canSyncGoogleSheets: false,
    },
  },
})
model AuthoringCatalogEnvelope {
  success: boolean;
  data: AuthoringCatalogData;
}

@example(#{
  success: true,
  data: #{
    id: "node-1",
    tableId: "tbl-atomic-notes",
    tableIdentifier: "atomic_notes",
    code: "NOTE-0001",
    title: "샘플 원자 노트",
    summary: "한줄 요약",
    markdownBody: "## 개요\n\n내용",
    attributes: #{ kind: "아이디어", tags: "demo" },
    links: #{},
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  },
})
model AuthoringItemDetailEnvelope {
  success: boolean;
  data: AuthoringItemDetail;
}

model SaveAuthoringItemRequest {
  id?: string;
  tableIdentifier: string;
  code?: string;
  title: string;
  summary?: string;
  markdownBody: string;
  attributes?: Record<unknown>;
  writeMarkdown?: boolean;
}

model SaveAuthoringItemResult {
  item: AuthoringItemDetail;
  autoAllocated: boolean;
  localPath?: string;
}

@example(#{
  success: true,
  data: #{
    item: #{
      id: "node-1",
      tableId: "tbl-atomic-notes",
      tableIdentifier: "atomic_notes",
      code: "NOTE-0001",
      title: "샘플 원자 노트",
      summary: "한줄 요약",
      markdownBody: "## 개요\n\n내용",
      attributes: #{ kind: "아이디어", tags: "demo" },
      links: #{},
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    },
    autoAllocated: true,
  },
})
model SaveAuthoringItemEnvelope {
  success: boolean;
  data: SaveAuthoringItemResult;
}

model AllocateKeyRequest {
  tableIdentifier: string;
  scopeKey?: string;
  idempotencyKey?: string;
}

model AllocateKeyResult {
  key: string;
  ruleCode: string;
  archetype: string;
  checkDigit: string;
  idempotentReplay: boolean;
}

@example(#{
  success: true,
  data: #{
    key: "NOTE-0001",
    ruleCode: "ATOMIC_NOTE",
    archetype: "ATOMIC",
    checkDigit: "NONE",
    idempotentReplay: false,
  },
})
model AllocateKeyEnvelope {
  success: boolean;
  data: AllocateKeyResult;
}

model VerifyKeyRequest {
  tableIdentifier: string;
  key: string;
}

model KeyDesignIssue {
  code: string;
  severity?: string;
  message: string;
}

model VerifyKeyResult {
  valid: boolean;
  key: string;
  ruleCode: string | null;
  issues: KeyDesignIssue[];
}

@example(#{
  success: true,
  data: #{
    valid: false,
    key: "EP01-SLOT02-NOTE",
    ruleCode: "ATOMIC_NOTE",
    issues: #[
      #{
        code: "ATOMIC_POSITIONAL_KEY_POLLUTION",
        severity: "error",
        message: "원자 키에는 슬롯/회차(EP/SLOT) 위치 토큰을 넣을 수 없습니다.",
      }
    ],
  },
})
model VerifyKeyEnvelope {
  success: boolean;
  data: VerifyKeyResult;
}

@example(#{
  success: false,
  error: "필수 입력 항목이 비어 있습니다: 메모 성격(kind)",
  code: "VALIDATION_ERROR",
  details: #{},
  errors: #[],
})
model AuthoringErrorEnvelope {
  success: boolean;
  error: string;
  code?: string;
  details?: Record<unknown>;
  errors?: Record<unknown>[];
}

@route("/api/author/catalog")
@tag("authoring")
@get
@summary("카탈로그 및 테이블 메타데이터 조회")
op getAuthoringCatalog(@query `table`?: string): {
  @statusCode statusCode: 200;
  @body body: AuthoringCatalogEnvelope;
};

@route("/api/author/items/{nodeId}")
@tag("authoring")
@get
@summary("문서/노트 단건 조회")
op getAuthoringItem(@path nodeId: string): {
  @statusCode statusCode: 200;
  @body body: AuthoringItemDetailEnvelope;
} | {
  @statusCode statusCode: 404;
  @body body: AuthoringErrorEnvelope;
};

@route("/api/author/items")
@tag("authoring")
@post
@summary("문서/노트 저장 및 필요 시 자동 채번")
op saveAuthoringItem(@body body: SaveAuthoringItemRequest): {
  @statusCode statusCode: 200;
  @body body: SaveAuthoringItemEnvelope;
} | {
  @statusCode statusCode: 400;
  @body body: AuthoringErrorEnvelope;
} | {
  @statusCode statusCode: 422;
  @body body: AuthoringErrorEnvelope;
};

@route("/api/author/keys/allocate")
@tag("authoring")
@post
@summary("@keyRule 기반 안전한 다음 키 발급")
op allocateAuthoringKey(@body body: AllocateKeyRequest): {
  @statusCode statusCode: 200;
  @body body: AllocateKeyEnvelope;
} | {
  @statusCode statusCode: 400;
  @body body: AuthoringErrorEnvelope;
};

@route("/api/author/keys/verify")
@tag("authoring")
@post
@summary("입력 키의 거버넌스 규칙 검증")
op verifyAuthoringKey(@body body: VerifyKeyRequest): {
  @statusCode statusCode: 200;
  @body body: VerifyKeyEnvelope;
};
