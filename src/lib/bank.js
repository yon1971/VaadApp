const ExcelJS = require('exceljs');

// Plain value from an ExcelJS cell value (handles formulas, rich text, links).
function plain(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if (v.formula !== undefined || v.sharedFormula !== undefined) return v.result === undefined ? null : plain(v.result);
    if (v.richText) return v.richText.map((r) => r.text).join('');
    if (v.text !== undefined) return v.text;
    if (v.error) return null;
    return String(v);
  }
  return v;
}

const text = (v) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim());

function toISODate(v) {
  if (v instanceof Date && !isNaN(v)) {
    // Excel dates come in as UTC midnight; guard against tz drift.
    const d = new Date(v.getTime() + 12 * 3600 * 1000);
    return d.toISOString().slice(0, 10);
  }
  if (typeof v === 'string') {
    const m = v.trim().match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
    if (m) {
      const y = m[3].length === 2 ? `20${m[3]}` : m[3];
      return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }
    if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  }
  return null;
}

function toNumber(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const s = v.replace(/[₪,\s]/g, '').replace(/^\((.*)\)$/, '-$1');
    if (/^-?\d+(\.\d+)?-?$/.test(s)) return s.endsWith('-') ? -parseFloat(s) : parseFloat(s);
  }
  return null;
}

// Finds the bank table header and maps its columns.
function findHeader(rows) {
  for (let r = 0; r < Math.min(rows.length, 40); r++) {
    const cells = rows[r].cells.map(text);
    const descCol = cells.findIndex((c) => c.includes('תיאור') || /description/i.test(c));
    const dateCol = cells.findIndex((c) => c === 'תאריך' || /^date$/i.test(c) || c === 'תאריך פעולה');
    if (descCol === -1 || dateCol === -1) continue;
    const find = (pred) => cells.findIndex(pred);
    const cols = {
      date: dateCol,
      valueDate: find((c) => c.includes('יום ערך') || c.includes('תאריך ערך') || /value date/i.test(c)),
      desc: descCol,
      amount: find((c) => (c.includes('זכות') && c.includes('חובה')) || /amount/i.test(c) || c.includes('סכום')),
      credit: find((c) => c.includes('זכות') && !c.includes('חובה')),
      debit: find((c) => c.includes('חובה') && !c.includes('זכות')),
      balance: find((c) => c.includes('יתרה') || /balance/i.test(c)),
      reference: find((c) => c.includes('אסמכתא') || c.includes('אסמכתה') || /reference/i.test(c)),
    };
    if (cols.amount === -1 && cols.credit === -1 && cols.debit === -1) continue;
    return { index: r, cols };
  }
  return null;
}

// Reads the classification block that sits under the bank rows in a manually
// prepared monthly tab: a label in the description column and a formula such
// as "=D9+D10+D12" in the amount column. Returns [{ label, section, rows }].
function readSummaryBlock(rows, startIdx, cols) {
  const amountCol = cols.amount !== -1 ? cols.amount : cols.credit;
  const out = [];
  let section = null;
  for (let r = startIdx; r < rows.length; r++) {
    const row = rows[r];
    const label = text(plain(row.raw[cols.desc]));
    if (!label) continue;
    if (label === 'הכנסות') { section = 'income'; continue; }
    if (label === 'הוצאות') { section = 'expense'; continue; }
    if (label.startsWith('סה"כ') || label.startsWith('סה״כ')) continue;
    const raw = row.raw[amountCol];
    const formula = raw && typeof raw === 'object' ? raw.formula : null;
    const refs = [];
    if (formula && /^[\s=+D\d()SUM-]*$/i.test(formula) && !/SUM|:/i.test(formula)) {
      for (const m of formula.matchAll(/D(\d+)/gi)) refs.push(Number(m[1]));
    }
    out.push({ label, section: section || 'expense', rows: refs });
  }
  return out;
}

function mostCommonPeriod(txns) {
  const counts = {};
  for (const t of txns) if (t.txnDate) counts[t.txnDate.slice(0, 7)] = (counts[t.txnDate.slice(0, 7)] || 0) + 1;
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

// Evaluates a simple arithmetic formula like "-1*198160" or "41535*12" when no cached result exists.
function evalSimple(formula) {
  const f = String(formula).replace(/^=/, '').replace(/\s/g, '');
  if (!/^[-+*/().\d]+$/.test(f)) return null;
  try { const v = Function(`"use strict";return (${f});`)(); return Number.isFinite(v) ? v : null; } catch (e) { return null; }
}
function cellNumber(raw) {
  if (raw && typeof raw === 'object' && raw.formula !== undefined) {
    if (typeof raw.result === 'number') return raw.result;
    return evalSimple(raw.formula);
  }
  return toNumber(plain(raw));
}

/**
 * Reads a cumulative report tab (like "דוח מצטבר"): budget per line, proposed
 * budget, note numbers, bank balances, investment result and notes.
 */
function parseReportSheet(ws) {
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const raw = [];
    row.eachCell({ includeEmpty: true }, (cell, col) => { raw[col - 1] = cell.value; });
    rows.push(raw);
  });
  const hi = rows.findIndex((r) => r.some((c) => text(plain(c)).startsWith('תקציב שנת')) && r.some((c) => text(plain(c)).includes('באור')));
  if (hi === -1) return null;
  const hdr = rows[hi].map((c) => text(plain(c)));
  const budgetCol = hdr.findIndex((c) => c.startsWith('תקציב שנת'));
  const proposedCol = hdr.findIndex((c) => c.includes('תקציב מוצע'));
  const noteCol = hdr.findIndex((c) => c.includes('באור'));
  const year = Number((hdr[budgetCol].match(/(20\d{2})/) || [])[1]) || null;
  const nameCol = budgetCol >= 2 ? noteCol - 1 : 1;
  const out = { year, lines: [], opening: [], closing: [], investment: null, notes: [] };
  let section = 'income'; let mode = 'lines'; let note = null;
  for (let r = hi + 1; r < rows.length; r++) {
    const raw = rows[r];
    const name = text(plain(raw[nameCol]));
    if (mode === 'notes') {
      const n = toNumber(plain(raw[nameCol - 1]));
      if (n !== null && name) { note = [name]; out.notes.push(note); } else if (name && note) note.push(name);
      continue;
    }
    if (!name) continue;
    if (name.startsWith('ביאורים')) { mode = 'notes'; continue; }
    if (name.startsWith('יתרות פתיחה')) { mode = 'opening'; continue; }
    if (name.startsWith('יתרות סגירה')) { mode = 'closing'; continue; }
    if (name.includes('מפעילות השקעה')) { out.investment = cellNumber(raw[budgetCol]); continue; }
    if (name.startsWith('סה"כ') || name.startsWith('סה״כ') || name.includes('מפעילות שוטפת')) { if (mode !== 'lines') mode = 'none'; continue; }
    if (mode === 'opening' || mode === 'closing') { out[mode].push({ label: name, amount: cellNumber(raw[budgetCol]) || 0 }); continue; }
    if (mode !== 'lines') continue;
    if (name.startsWith('הכנסות שוטפות')) { section = 'income'; continue; }
    if (name.startsWith('הוצאות שוטפות')) { section = 'expense'; continue; }
    if (name.startsWith('פרוייקטים') || name.startsWith('פרויקטים')) { section = 'project'; continue; }
    const noteRef = toNumber(plain(raw[noteCol]));
    out.lines.push({ name, section, noteRef: noteRef ? Math.abs(noteRef) : null,
      budget: cellNumber(raw[budgetCol]), proposed: proposedCol !== -1 ? cellNumber(raw[proposedCol]) : null });
  }
  out.notes = out.notes.map((n) => n.join('\n'));
  return out;
}

/**
 * Parses a bank export workbook. Every sheet that contains a bank table is
 * returned as one month: { sheetName, period, txns, summary }.
 */
async function parseWorkbook(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const months = [];
  let report = null;
  for (const ws of wb.worksheets) {
    const rep = parseReportSheet(ws);
    if (rep) { report = rep; continue; }
    const rows = [];
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const raw = [];
      row.eachCell({ includeEmpty: true }, (cell, col) => { raw[col - 1] = cell.value; });
      rows.push({ rowNumber, raw, cells: raw.map(plain) });
    });
    const header = findHeader(rows);
    if (!header) continue;
    const { cols } = header;
    const txns = [];
    let last = header.index;
    for (let r = header.index + 1; r < rows.length; r++) {
      const c = rows[r].cells;
      const txnDate = toISODate(c[cols.date]);
      if (!txnDate) continue;
      let amount = cols.amount !== -1 ? toNumber(c[cols.amount]) : null;
      if (amount === null && (cols.credit !== -1 || cols.debit !== -1)) {
        const cr = cols.credit !== -1 ? toNumber(c[cols.credit]) || 0 : 0;
        const db = cols.debit !== -1 ? toNumber(c[cols.debit]) || 0 : 0;
        amount = cr - Math.abs(db);
      }
      if (amount === null) continue;
      txns.push({
        rowNumber: rows[r].rowNumber,
        txnDate,
        valueDate: cols.valueDate !== -1 ? toISODate(c[cols.valueDate]) : null,
        description: text(c[cols.desc]),
        amount: Math.round(amount * 100) / 100,
        balance: cols.balance !== -1 ? toNumber(c[cols.balance]) : null,
        reference: cols.reference !== -1 ? text(c[cols.reference]) || null : null,
      });
      last = r;
    }
    if (!txns.length) continue;
    months.push({
      sheetName: ws.name,
      period: mostCommonPeriod(txns),
      txns,
      summary: readSummaryBlock(rows, last + 1, cols),
    });
  }
  months.report = report;
  return months;
}

module.exports = { parseWorkbook, toISODate, toNumber };
