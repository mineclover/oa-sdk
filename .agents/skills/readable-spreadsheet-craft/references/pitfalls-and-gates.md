# Google Sheets API & OOXML Pitfalls & Gates

Reference checklist distilled from production debugging on live Google Sheets and desktop `.xlsx` viewers.

## 1. Google Sheets API Pitfalls

1. **Stale `hiddenByUser: true` after `deleteDimensionGroup` / `clearDimensionGroups`**
   - *Symptom*: Inserting a new human column (e.g., `문서 열기` at `H` or `노트 열기` at `G`) where old collapsed columns used to sit leaves the new visible column hidden (`hiddenByUser: true`) in the UI, even though API `values.get` reads its formula normally.
   - *Defense*: Always emit `updateDimensionProperties` with `{ hiddenByUser: false }` over `[0, colCount)` before calling `setDimensionGroup(..., { collapsed: true })`, and validate `data(columnMetadata(hiddenByUser,hiddenByFilter))` in `auditColumnVisibilityAndLinks`.

2. **Float `fontSize` causes `TYPE_INT32` 400 InvalidArgument**
   - *Symptom*: Fractional `fontSize` (e.g., `9.5`) fails batchUpdate.
   - *Defense*: Always pass integer font sizes (`8`, `9`, `10`, `11`, `24`).

3. **`listNamedRanges` materializes `endRowIndex` as `sheet.rowCount`**
   - *Symptom*: Even when `addNamedRange` omits `endRowIndex` (open-ended range), `listNamedRanges` returns `endRowIndex === gridProperties.rowCount`.
   - *Defense*: Treat open-ended verification as `r.endRowIndex === undefined || (rowCount !== undefined && r.endRowIndex >= rowCount)`.

4. **Internal `#gid=` hyperlinks vs external URLs in `CellData.hyperlink`**
   - *Symptom*: Google Sheets formulas like `=HYPERLINK("https://docs.google.com/spreadsheets/d/<ID>/edit#gid=123", "...")` jump tabs cleanly in the browser UI, yet Sheets API `CellData.hyperlink` returns `null` for same-spreadsheet `#gid=` jumps while populating `CellData.hyperlink` for external `https://drive.google.com/...` and `https://docs.google.com/document/...` URLs.
   - *Defense*: Assert `CellData.hyperlink` on external artifact/folder links (`dashboardLinks` and `linkColumns`), not on internal same-book tab-jump cells.

5. **Hiding all visible tabs throws an API error**
   - *Defense*: Always sort `updateSheetProperties` updates with `hidden: false` tabs before `hidden: true` tabs (`migrateAndOrderTabs`).

## 2. OOXML (`.xlsx`) Link Compatibility

- Desktop Excel and macOS Numbers do not reliably make `=HYPERLINK(...)` cells clickable from formula text alone when a sheet writer omits formula result types or OOXML hyperlink metadata:
  1. Emit `t="str"` on `<c>` cells whose formula evaluates to a string (such as `=HYPERLINK(...)`), and `t="b"` for boolean formula results.
  2. Emit `<hyperlinks><hyperlink ref="H2" r:id="rId1"/></hyperlinks>` in `xl/worksheets/sheetN.xml` plus matching `xl/worksheets/_rels/sheetN.xml.rels` relationships (`TargetMode="External"` for external HTTP/HTTPS/file URIs, `location="..."` for internal `#Sheet!A1` jumps).
  3. When generating `--link-mode local` `.xlsx` files outside the docs directory (so `path.relative()` starts with `..`), convert local `.md` targets to `pathToFileURL(absPath).href` (`file:///...`) so desktop spreadsheets open the file cleanly.

## 3. Targeted Incremental Edits (`by-mapping`)

- Never overwrite Primary Key columns via `planTargetedCellEdits`:
  - Pass `target: { kind: "by-mapping", mappingKey, pkValue, cardinality: "exactly-one", mergeSafety: "fail-on-merged-member", formulaGuard: "fail-on-formula" }`.
  - Guard every mutation call with `assertNotPkMappingKey(registry, sheetKey, mappingKey)` beforehand.
