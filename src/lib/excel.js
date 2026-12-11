const ExcelJS = require('exceljs');

// Turns an ExcelJS cell value into a plain JS value (string / number / Date).
function plain(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if (v.result !== undefined) return plain(v.result); // formula
    if (v.richText) return v.richText.map((r) => r.text).join('');
    if (v.text !== undefined) return v.text; // hyperlink
    return String(v);
  }
  return v;
}

/**
 * Reads the bank billing file. For now this is generic: it takes the first
 * worksheet, finds the header row (the first row with 3+ filled cells), and
 * returns the headers plus every data row below it.
 *
 * TODO: once the sample bank files arrive, map the real columns
 * (date, description, amount, apartment...) here.
 */
async function parseBankFile(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets[0];
  if (!ws) throw new Error('empty workbook');

  const grid = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const vals = [];
    row.eachCell({ includeEmpty: true }, (cell, col) => { vals[col - 1] = plain(cell.value); });
    grid.push(vals);
  });

  const headerIdx = grid.findIndex((r) => r.filter((c) => c !== null && c !== undefined && c !== '').length >= 3);
  if (headerIdx === -1) throw new Error('no header row');
  const headers = grid[headerIdx].map((h, i) => (h === null || h === undefined || h === '' ? `#${i + 1}` : String(h).trim()));
  const rows = grid
    .slice(headerIdx + 1)
    .filter((r) => r.some((c) => c !== null && c !== undefined && c !== ''))
    .map((r) => headers.map((_, i) => {
      const v = r[i];
      return v instanceof Date ? v.toISOString().slice(0, 10) : v === undefined ? null : v;
    }));
  return { headers, rows };
}

/**
 * Builds the monthly result from the parsed rows.
 * TODO: replace with the exact layout of the last tab in the sample file.
 */
function buildResult({ headers, rows }) {
  return { headers, rows };
}

async function resultToWorkbook(result, { title, rtl }) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(title.slice(0, 31), { views: [{ rightToLeft: !!rtl }] });
  ws.addRow(result.headers).font = { bold: true };
  for (const r of result.rows) ws.addRow(r);
  ws.columns.forEach((c) => { c.width = 18; });
  return wb.xlsx.writeBuffer();
}

module.exports = { parseBankFile, buildResult, resultToWorkbook };
