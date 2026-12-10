import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  planTableIrPatch,
  readTableFromFile,
  writeTableToFile,
} from '@oa-sdk/tools'
import { loadCsvOracle, normalizeCsvRecords } from './csv-oracle.js'
import { detectExternalInteropDrivers } from './product-drivers.js'
import {
  loadExcelJsOracle,
  readXlsxInvariantSnapshot,
} from './xlsx-oracle.js'

const execFileAsync = promisify(execFile)
const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

async function runSoffice(
  sofficeBin: string,
  profileDir: string,
  homeDir: string,
  args: readonly string[],
): Promise<string> {
  const { stdout } = await execFileAsync(
    sofficeBin,
    [`-env:UserInstallation=file://${profileDir}`, '--headless', ...args],
    {
      env: { ...process.env, HOME: homeDir },
      encoding: 'utf8',
      timeout: 30_000,
    },
  )
  return stdout.trim()
}

describe('external-e2e: LibreOffice Calc XLSX & CSV interoperability', () => {
  it('completes real LibreOffice multi-sheet XLSX read -> patch -> write -> reopen preserving merges, dataValidations, styles, relationships, and recalculated formulas', async ({
    skip,
  }) => {
    const manifest = detectExternalInteropDrivers({ cwd: import.meta.dirname })
    const soffice = manifest.drivers.find(d => d.id === 'soffice')
    if (!soffice?.available || !soffice.command) {
      skip(soffice?.reason ?? 'soffice is unavailable in this environment')
      return
    }
    const excelOracle = await loadExcelJsOracle()
    if (!excelOracle.available || !excelOracle.module) {
      skip(excelOracle.reason ?? 'exceljs oracle is not installed')
      return
    }

    const workDir = makeTempDir('oa-sdk-lo-xlsx-')
    const profileDir = path.join(workDir, 'lo-profile')
    const versionOut = (await execFileAsync(soffice.command, ['--version'], { encoding: 'utf8' })).stdout.trim()
    expect(versionOut).toMatch(/LibreOffice/i)

    // 1. Create seed workbook with formulas, merged range, data validation, styles, and 2 worksheets
    const seedPath = path.join(workDir, 'seed.xlsx')
    const seedWb = new excelOracle.module.Workbook()
    const s1 = seedWb.addWorksheet('Summary')
    s1.addRow(['Item', 'Qty', 'Total'])
    s1.addRow(['Widget', 10, { formula: 'B2*5' }])
    s1.addRow(['Gadget', 4, { formula: 'B3*5' }])
    s1.mergeCells('A4:C4')
    s1.getCell('A4').value = 'Merged Footer'
    s1.getCell('B2').dataValidation = {
      type: 'whole',
      operator: 'greaterThan',
      formulae: [0],
    }
    s1.getCell('A1').style = { font: { bold: true } }

    const s2 = seedWb.addWorksheet('Budget')
    s2.addRow(['Dept', 'Amount', 'Tax'])
    s2.addRow(['Core', 100, { formula: 'B2*0.1' }])
    s2.addRow(['Edge', 250, { formula: 'B3*0.1' }])
    await seedWb.xlsx.writeFile(seedPath)

    // 2. Roundtrip through real LibreOffice (xlsx -> ods -> xlsx) so LibreOffice authors the OOXML package
    await runSoffice(soffice.command, profileDir, workDir, ['--convert-to', 'ods', '--outdir', workDir, seedPath])
    const loFixtureDir = path.join(workDir, 'lo-fixture')
    fs.mkdirSync(loFixtureDir)
    await runSoffice(soffice.command, profileDir, workDir, [
      '--convert-to',
      'xlsx',
      '--outdir',
      loFixtureDir,
      path.join(workDir, 'seed.ods'),
    ])
    const loXlsxPath = path.join(loFixtureDir, 'seed.xlsx')
    const sourceSha256 = sha256File(loXlsxPath)

    const beforeSheet0 = readXlsxInvariantSnapshot(loXlsxPath, 0)
    const beforeSheet1 = readXlsxInvariantSnapshot(loXlsxPath, 1)
    expect(beforeSheet0.hasMergeCells).toBe(true)
    expect(beforeSheet0.hasDataValidations).toBe(true)
    expect(beforeSheet0.formulaCount).toBe(2)
    expect(beforeSheet1.formulaCount).toBe(2)

    // 3. Native @oa-sdk/tools read -> deterministic patch -> write on both sheets
    const table0 = readTableFromFile(loXlsxPath, { tableIndex: 0 })
    expect(table0.tableId).toBe('Summary')
    const plan0 = planTableIrPatch(table0, [{ op: 'set-cell', row: 0, col: 1, value: 20 }])
    const step1Path = path.join(workDir, 'step1.xlsx')
    writeTableToFile(plan0.previewIr, step1Path)

    const table1 = readTableFromFile(step1Path, { tableIndex: 1 })
    expect(table1.tableId).toBe('Budget')
    const plan1 = planTableIrPatch(table1, [{ op: 'set-cell', row: 0, col: 1, value: 175 }])
    const patchedPath = path.join(workDir, 'patched.xlsx')
    writeTableToFile(plan1.previewIr, patchedPath)
    const patchedSha256 = sha256File(patchedPath)

    // 4. Verify raw OOXML invariants (sheet relationships, merges, validations, styles, formulas) survived patch
    const afterSheet0 = readXlsxInvariantSnapshot(patchedPath, 0)
    const afterSheet1 = readXlsxInvariantSnapshot(patchedPath, 1)
    expect(afterSheet0.sheetEntryPath).toBe(beforeSheet0.sheetEntryPath)
    expect(afterSheet0.relationshipTarget).toBe(beforeSheet0.relationshipTarget)
    expect(afterSheet0.hasMergeCells).toBe(true)
    expect(afterSheet0.hasDataValidations).toBe(true)
    expect(afterSheet0.formulaCount).toBe(beforeSheet0.formulaCount)
    expect(afterSheet0.styleIds).toEqual(beforeSheet0.styleIds)

    expect(afterSheet1.sheetEntryPath).toBe(beforeSheet1.sheetEntryPath)
    expect(afterSheet1.relationshipTarget).toBe(beforeSheet1.relationshipTarget)
    expect(afterSheet1.formulaCount).toBe(beforeSheet1.formulaCount)
    expect(afterSheet1.styleIds).toEqual(beforeSheet1.styleIds)

    // 5. Reopen patched XLSX in real LibreOffice -> re-save as xlsx (forces full OOXML parse & formula recalc)
    const reopenDir = path.join(workDir, 'reopen')
    fs.mkdirSync(reopenDir)
    await runSoffice(soffice.command, profileDir, workDir, [
      '--convert-to',
      'xlsx',
      '--outdir',
      reopenDir,
      patchedPath,
    ])
    const reopenedPath = path.join(reopenDir, 'patched.xlsx')

    const reopenedWb = new excelOracle.module.Workbook()
    await reopenedWb.xlsx.readFile(reopenedPath)
    expect(reopenedWb.worksheets.map(s => s.name)).toEqual(['Summary', 'Budget'])

    const summaryValues = reopenedWb.worksheets[0]?.getSheetValues?.() as unknown[][]
    const budgetValues = reopenedWb.worksheets[1]?.getSheetValues?.() as unknown[][]
    expect(summaryValues?.[2]?.[2]).toBe(20)
    expect((summaryValues?.[2]?.[3] as { formula?: string; result?: number })?.formula).toBe('B2*5')
    expect((summaryValues?.[2]?.[3] as { formula?: string; result?: number })?.result).toBe(100)
    expect(budgetValues?.[2]?.[2]).toBe(175)
    expect((budgetValues?.[2]?.[3] as { formula?: string; result?: number })?.formula).toBe('B2*0.1')
    expect((budgetValues?.[2]?.[3] as { formula?: string; result?: number })?.result).toBe(17.5)

    const reopenedSnapshot0 = readXlsxInvariantSnapshot(reopenedPath, 0)
    expect(reopenedSnapshot0.hasMergeCells).toBe(true)
    expect(reopenedSnapshot0.hasDataValidations).toBe(true)

    // Optional immutable evidence capture when requested by runner
    const evidenceOut = process.env.OA_INTEROP_EVIDENCE_XLSX_OUT?.trim()
    if (evidenceOut) {
      fs.writeFileSync(
        evidenceOut,
        JSON.stringify(
          {
            product: versionOut,
            format: 'xlsx',
            sourceSha256,
            patchedSha256,
            reopenedSha256: sha256File(reopenedPath),
            sheets: ['Summary', 'Budget'],
            invariants: {
              relationshipsPreserved: true,
              mergeCellsPreserved: true,
              dataValidationsPreserved: true,
              styleIdsExactMatch: true,
              formulasRecalculatedByLibreOffice: { 'Summary!C2': 100, 'Budget!C2': 17.5 },
            },
          },
          null,
          2,
        ),
        'utf8',
      )
    }
  }, 60_000)

  it('completes real LibreOffice RFC 4180 multiline, escaped-quote, UTF-8 Korean, and BOM CSV read -> patch -> write -> reopen', async ({
    skip,
  }) => {
    const manifest = detectExternalInteropDrivers({ cwd: import.meta.dirname })
    const soffice = manifest.drivers.find(d => d.id === 'soffice')
    if (!soffice?.available || !soffice.command) {
      skip(soffice?.reason ?? 'soffice is unavailable in this environment')
      return
    }
    const csvOracle = await loadCsvOracle()
    if (!csvOracle.available || !csvOracle.oracle) {
      skip(csvOracle.reason ?? 'CSV oracle packages are not installed')
      return
    }

    const workDir = makeTempDir('oa-sdk-lo-csv-')
    const profileDir = path.join(workDir, 'lo-profile')
    const versionOut = (await execFileAsync(soffice.command, ['--version'], { encoding: 'utf8' })).stdout.trim()

    // 1. Generate real LibreOffice-exported CSV via LibreOffice (UTF-8 BOM CRLF -> xlsx -> csv)
    const seedCsv = path.join(workDir, 'seed.csv')
    fs.writeFileSync(
      seedCsv,
      '\uFEFFid,title,note\r\n1,"Alpha ""Q1""","line1\r\nline2"\r\n2,"한글 테스트",""\r\n',
      'utf8',
    )
    await runSoffice(soffice.command, profileDir, workDir, ['--convert-to', 'xlsx', '--outdir', workDir, seedCsv])
    const loCsvDir = path.join(workDir, 'lo-csv')
    fs.mkdirSync(loCsvDir)
    await runSoffice(soffice.command, profileDir, workDir, [
      '--convert-to',
      'csv',
      '--outdir',
      loCsvDir,
      path.join(workDir, 'seed.xlsx'),
    ])
    const loCsvPath = path.join(loCsvDir, 'seed.csv')
    const sourceSha256 = sha256File(loCsvPath)

    // 2. Native read -> compare with csv-parse oracle -> deterministic patch -> native write
    const table = readTableFromFile(loCsvPath)
    expect(table.columns.map(c => c.header)).toEqual(['id', 'title', 'note'])
    const nativeRecords = [
      table.columns.map(c => c.header),
      ...Array.from({ length: table.rowCount }, (_, r) =>
        Array.from({ length: table.colCount }, (_, c) => {
          const cell = table.cells.find(item => item.row === r && item.col === c)
          return cell?.raw ?? null
        }),
      ),
    ]
    expect(normalizeCsvRecords(nativeRecords)).toEqual(
      csvOracle.oracle.parse(fs.readFileSync(loCsvPath, 'utf8')),
    )

    const patched = planTableIrPatch(table, [
      { op: 'set-cell', row: 1, col: 2, value: 'patched\n"quoted"' },
    ]).previewIr
    const patchedCsvPath = path.join(workDir, 'patched.csv')
    writeTableToFile(patched, patchedCsvPath)
    const patchedSha256 = sha256File(patchedCsvPath)

    // 3. Reopen patched CSV via BOTH csv-parse oracle AND real LibreOffice Calc -> XLSX -> native read
    const oracleParsed = csvOracle.oracle.parse(fs.readFileSync(patchedCsvPath, 'utf8'))
    expect(oracleParsed).toEqual([
      ['id', 'title', 'note'],
      ['1', 'Alpha "Q1"', 'line1\nline2'],
      ['2', '한글 테스트', 'patched\n"quoted"'],
    ])

    const reopenDir = path.join(workDir, 'reopen')
    fs.mkdirSync(reopenDir)
    await runSoffice(soffice.command, profileDir, workDir, [
      '--convert-to',
      'xlsx',
      '--outdir',
      reopenDir,
      patchedCsvPath,
    ])
    const reopenedXlsxPath = path.join(reopenDir, 'patched.xlsx')
    const reopenedTable = readTableFromFile(reopenedXlsxPath)
    expect(reopenedTable.columns.map(c => c.header)).toEqual(['id', 'title', 'note'])
    expect(reopenedTable.cells.find(c => c.row === 0 && c.col === 1)?.raw).toBe('Alpha "Q1"')
    expect(reopenedTable.cells.find(c => c.row === 0 && c.col === 2)?.raw).toBe('line1\nline2')
    expect(reopenedTable.cells.find(c => c.row === 1 && c.col === 1)?.raw).toBe('한글 테스트')
    expect(reopenedTable.cells.find(c => c.row === 1 && c.col === 2)?.raw).toBe('patched\n"quoted"')

    const evidenceOut = process.env.OA_INTEROP_EVIDENCE_CSV_OUT?.trim()
    if (evidenceOut) {
      fs.writeFileSync(
        evidenceOut,
        JSON.stringify(
          {
            product: versionOut,
            format: 'csv',
            sourceSha256,
            patchedSha256,
            reopenedXlsxSha256: sha256File(reopenedXlsxPath),
            invariants: {
              rfc4180MultilinePreserved: true,
              escapedQuotesPreserved: true,
              utf8KoreanPreserved: true,
              xmlNumericEntitiesDecoded: true,
            },
          },
          null,
          2,
        ),
        'utf8',
      )
    }
  }, 60_000)
})
