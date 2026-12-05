---
name: readable-spreadsheet-craft
description: >-
  Domain-independent skill for designing, polishing, and auditing human-readable
  Excel (.xlsx) and Google Sheets workbooks using 2-layer Human/System tab and
  column separation, mandatory hiddenByUser: false reset before folding, native
  conditional formatting and dropdowns with trailing buffer pre-formatting,
  open-ended Named Ranges, clickable OOXML hyperlinks, and the 9-gate
  fail-closed verifySpreadsheetContract quality check. Use whenever building,
  restyling, or verifying Excel/Google Sheets deliverables meant for humans.
---

# Readable Spreadsheet Craft

Design and verify spreadsheets as readable, extensible operational consoles—separating **Human Front Layer** controls from **System Back Layer** metadata.

Shared TypeScript engine:
- [SpreadsheetContract.ts](../../../references/bun-graph-db/src/application/spreadsheets/SpreadsheetContract.ts)
- [GoogleSheetsPolishEngine.ts](../../../references/bun-graph-db/src/application/spreadsheets/GoogleSheetsPolishEngine.ts)
- [SpreadsheetVerifyGate.ts](../../../references/bun-graph-db/src/application/spreadsheets/SpreadsheetVerifyGate.ts)

---

## 1. 2-Layer Separation Architecture

1. **Tab Ordering & Visibility (`TAB_PLACEMENTS`)**:
   - Place all **Human Layer** tabs first (`index: 0..k-1`, `hidden: false`): e.g., Dashboard, operational trackers, audit logs.
   - Place all **System Layer** tabs last (`index: k..n-1`, `hidden: true`): e.g., `_Sys_Codebook`, `_Sys_SchemaSpec`, `_SheetMappings`.
   - Protect every hidden system tab with `warningOnly: true` and description prefix `[System Layer]`.
2. **Column Folding Boundary (`collapseCols`)**:
   - Keep every human-facing column contiguous on the left (`0 .. collapseCols.startIndex - 1`).
   - Place system/raw columns (`revision`, `topic_code`, `idempotency_key`, raw enum codes) strictly on the right (`collapseCols.startIndex .. collapseCols.endIndex`).
   - Differentiate header tone: Human columns `#0F172A`, folded System columns `#334155`, 1st row frozen (`freeze({ rows: 1 })`).
   - Fail closed if any `human` column or clickable `link` column is declared inside or after `collapseCols`.

---

## 2. Readability & Dynamic Expansion Rules

- **Typography & Grid**: `Noto Sans KR` (`10pt`) for prose, `Roboto Mono` (`9pt`) for IDs/codes/tags, generous row heights (`42-48px`), `wrapStrategy: "WRAP"`, `hideGridlines: true`, and `hide-repeats` on grouped parent columns.
- **No Inline Per-Row Colors on Status/Badges**: Use native Google Sheets Conditional Formatting (`CONDITIONAL_BADGE_RULES`) and List Data Validation (`DATA_VALIDATION_RULES`) anchored from `startRowIndex: 1` with no `endRowIndex` (open-ended) so appended rows inherit badges and dropdowns automatically.
- **Trailing Buffer Pre-Formatting**: Pre-format at least `20` buffer rows below `actualRows` (or up to `trimRowCount`) with font, alignment, wrap, and crisp borders.
- **Open-Ended Named Ranges + Codebook Bridge**: Rebind all formula targets as open-ended `NR_*` Named Ranges via `_SheetMappings` header lookup; translate human labels to system codes through `_Sys_Codebook` (`INDEX/MATCH`) and exclude placeholder sentinel tokens (e.g., `(미편성) (-)`) in `COUNTIFS`.
- **Platform-Safe Clickable Links**: Ensure OOXML writers emit `t="str"` on string-result formula cells alongside `<hyperlinks>` and `xl/worksheets/_rels/sheetN.xml.rels`; use `file:///...` fallback instead of parent `../` traversals when `.xlsx` files live outside document folders.

---

## 3. Mandatory Un-hide Before Fold Procedure

Google Sheets API `deleteDimensionGroup` (used by `clearDimensionGroups`) removes column group brackets **without clearing `hiddenByUser: true`**. When inserting or shifting visible columns rightwards, previously collapsed columns stay hidden unless explicitly reset.

Always execute in this exact order (`polishDataTab`):
1. `clearDimensionGroups(..., { dimension: "COLUMNS" })`
2. `unhideColumnsReq(sheetId, 0, colCount)` (`updateDimensionProperties` `hiddenByUser: false` across ALL columns)
3. Apply widths, headers, buffer formatting, conditional rules, and validations
4. `setDimensionGroup(..., { collapsed: true, depth: 1 })` over `[collapseCols.startIndex, collapseCols.endIndex)`

---

## 4. Standardized 9-Gate Exit Verification

Before declaring any Google Sheet deliverable done, run `verifySpreadsheetContract` (or inspect live `columnMetadata` + `rowData`) to enforce all 9 fail-closed gates:

1. **Tab placement & visibility** (`index`, `hidden`)
2. **System tab protections** (`warningOnly: true`, `[System Layer]`)
3. **Collapsed column groups** (`collapsed: true` matching `collapseCols`)
4. **Conditional formatting count** matches contract
5. **`_SheetMappings` audit** (`driftedCount === 0`, `missingCount === 0`)
6. **Open-ended Named Ranges** match mapped header columns and cover `rowCount`
7. **Formula error inventory** (`errorCellCount === 0`)
8. **Cross-tab KPI reconciliation** (optional `kpiReconciler`)
9. **Column visibility & live hyperlinks** (`auditColumnVisibilityAndLinks`): every human column has `hiddenByUser === false` and `!hiddenByFilter`, every collapsed system column has `hiddenByUser === true`, and every linked cell resolves a valid live `hyperlink` URL

For detailed Google Sheets API quirks and OOXML troubleshooting, see [references/pitfalls-and-gates.md](./references/pitfalls-and-gates.md).
