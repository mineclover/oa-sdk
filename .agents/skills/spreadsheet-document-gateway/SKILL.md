---
name: spreadsheet-document-gateway
description: >-
  Composes readable-spreadsheet-craft to build and operate bidirectional
  spreadsheet gateways linking Excel (.xlsx) and Google Sheets with TypeSpec
  (schema.tsp), SQLite (bun-graph-db), and real documents (.md and Google Docs
  tracked in doc-links.json). Use when deriving SpreadsheetContracts from
  TypeSpec, exporting local/drive hyperlinked workbooks, executing safe
  by-mapping status/append syncs, or running bidirectional Pull-Issue-Create-Push
  gateway synchronization.
---

# Spreadsheet Document Gateway

Operate spreadsheets as a **live bidirectional operational gateway**: human edits or blank/`AUTO` rows in `.xlsx` / Google Sheets sync back to `bun-graph-db` SQLite, trigger immutable key issuance + pollution blocking, create real `.md` / Google Docs artifacts, update `doc-links.json`, and write clickable links back to the sheet.

**Prerequisite Presentation & Quality Standard**: Always apply [readable-spreadsheet-craft](../readable-spreadsheet-craft/SKILL.md) for 2-layer separation, un-hide before fold, native badges/validations, OOXML hyperlinks, and the 9-gate exit verification.

Canonical reference:
- [SPREADSHEET_GATEWAY_AND_READABLE_SHEETS.md](../../../references/bun-graph-db/docs/guides/SPREADSHEET_GATEWAY_AND_READABLE_SHEETS.md)
- Reference implementation: [examples/company-docs-and-notes/](../../../references/bun-graph-db/examples/company-docs-and-notes/)

---

## Step 1 — Derive Contract from TypeSpec (`schema.tsp` -> `SpreadsheetContract`)

1. Define tables, `@eavTable`, `@keyRule`, `@columnRole`, and string-union enums in `schema.tsp`.
2. Build the contract declaratively with `deriveSpreadsheetContractFromTypeSpec(schemaTsp, input)` from [SpreadsheetContract.ts](../../../references/bun-graph-db/src/application/spreadsheets/SpreadsheetContract.ts):
   - Set `layer: "human" | "system"` on every column (all `"human"` columns contiguous on the left).
   - Bind `sourceTable` + `sourceField` so dropdown enum values (`derivedEnums`) and semantic defaults resolve from `schema.tsp` rather than drifting duplicates.
   - Declare `link: { pkColIndex, placeholder, requiredPrefix }` on clickable document-link columns so `validateSpreadsheetContract` guarantees links sit outside `collapseCols`.

## Step 2 — Export Readable Workbook & Configure Link Mode

```bash
cd /Users/junwoobang/workflow/oa-sdk/references/bun-graph-db
pnpm run demo:docs-notes:xlsx -- \
  --database-path <DB_PATH> \
  --link-mode <auto|drive|local> \
  --out <OUT_XLSX>
```

- `--link-mode local`: resolves relative paths to `.md` files (falling back to `file:///...` if outside the `.xlsx` folder hierarchy).
- `--link-mode drive`: binds Google Docs URLs from `doc-links.json`.
- `--link-mode auto`: prefers Drive URLs from `doc-links.json` when available, otherwise local `.md` links.

## Step 3 — Polish Live Google Sheet (Full Layout Sync or Format-Only)

- **Formatting / un-hiding only** (safe when live sheet already has synced rows):
  ```bash
  pnpm run demo:docs-notes:polish -- --spreadsheet-id <SPREADSHEET_ID>
  ```
- **Full `.xlsx` overlay + polish** (initial upload or full reset):
  ```bash
  pnpm run demo:docs-notes:polish -- --spreadsheet-id <SPREADSHEET_ID> --sync-from-xlsx <OUT_XLSX>
  ```
- Uses `GoogleSheetsPolishEngine.ts` (`migrateAndOrderTabs`, `syncTabsFromXlsx`, `polishDataTab`, `applySystemTabProtections`, `resolveAndSyncNamedRanges`) — never overwrite live data tabs unless `--sync-from-xlsx` is intended.
- **Auth constraint**: Always use `@google-tools` with OAuth2 (`--account astralclover@gmail.com` or user account) for My Drive / Google Docs writes; keep all created Drive files strictly inside the designated project folder.

## Step 4 — Incremental Sync & Bidirectional Gateway

1. **Incremental mutation without re-polishing**:
   - Single-cell status transition via `by-mapping` + `assertNotPkMappingKey`:
     `pnpm run demo:docs-notes:sync -- --spreadsheet-id <SPREADSHEET_ID> --mode set-status --doc DOC-2026-0003 --status 검토중`
   - Atomic note + ledger append (optionally creating a Google Doc from `--from-md`):
     `pnpm run demo:docs-notes:sync -- --spreadsheet-id <SPREADSHEET_ID> --mode append-note ...`
2. **Bidirectional Pull -> Issue -> Create Artifact -> Push (`gateway-sync.ts`)**:
   - `.xlsx`: `pnpm run demo:docs-notes:gateway -- --xlsx <XLSX_PATH> --database-path <DB_PATH>`
   - Live Google Sheets: `pnpm run demo:docs-notes:gateway -- --spreadsheet-id <SPREADSHEET_ID> --database-path <DB_PATH>`
   - Automatically detects modified statuses, blank/`AUTO`/`NEW`/`자동`/`신규` PK rows (issuing keys + creating `.md`/Google Docs), and rejects polluted positional keys (`EP01-SLOT02-NOTE`) into `BLOCKED` ledger rows without creating artifacts.
3. **Interactive Authoring Workbench (`/studio/author` + `/api/author/*`)**:
   - Launch with `pnpm run demo:docs-notes:author -- --database-path <DB_PATH> --spreadsheet-id <SPREADSHEET_ID>`.
   - Provides browser Markdown authoring, `@keyRule` auto-key issuance/hygiene checks, `.md` YAML frontmatter persistence, `.xlsx` export, gateway sync, and 9-gate Verify in one view.

## Step 5 — Mandatory 9-Gate Verification

Run the fail-closed verifier and unit suite before reporting completion:

```bash
pnpm run demo:docs-notes:verify -- --spreadsheet-id <SPREADSHEET_ID>
pnpm exec vitest run tests/unit/spreadsheet-contract-and-verify.test.ts tests/unit/company-docs-and-notes-sheet-contract.test.ts tests/unit/company-docs-and-notes-gateway.test.ts
```

Confirm `"ok": true`, `"columnVisibilityVerified": true`, zero mapping drift, zero formula errors, and reconciled `verifiedLinks`.
