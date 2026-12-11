const ExcelJS = require('exceljs');
const db = require('../db');
const { listCategories } = require('./categories');

const num = (v) => (v === null || v === undefined ? null : Number(v));

/** Collects everything needed for one building's yearly report. */
async function loadYear(building, year) {
  const cats = await listCategories(building.id);
  const { rows: uploads } = await db.query(
    `SELECT id, period, filename, sheet_name FROM uploads WHERE building_id = $1 AND period LIKE $2 ORDER BY period`,
    [building.id, `${year}-%`]);
  const months = uploads.map((u) => ({ ...u, month: Number(u.period.slice(5, 7)) }));
  const { rows: txns } = await db.query(
    `SELECT t.*, u.period FROM transactions t JOIN uploads u ON u.id = t.upload_id
      WHERE u.building_id = $1 AND u.period LIKE $2 ORDER BY u.period, t.line_no`,
    [building.id, `${year}-%`]);
  for (const t of txns) { t.amount = num(t.amount); t.balance = num(t.balance); }

  // values[catId][month] = sum
  const values = {};
  const unclassified = {};
  for (const t of txns) {
    const m = Number(t.period.slice(5, 7));
    if (!t.category_id) { unclassified[m] = (unclassified[m] || 0) + 1; continue; }
    values[t.category_id] = values[t.category_id] || {};
    values[t.category_id][m] = Math.round(((values[t.category_id][m] || 0) + t.amount) * 100) / 100;
  }

  const { rows: b } = await db.query(
    'SELECT category_id, year, amount FROM budgets WHERE building_id = $1 AND year IN ($2, $3)',
    [building.id, year, year + 1]);
  const budget = {}; const proposed = {};
  for (const r of b) (r.year === year ? budget : proposed)[r.category_id] = num(r.amount);

  const { rows: yr } = await db.query('SELECT * FROM year_reports WHERE building_id = $1 AND year = $2', [building.id, year]);
  const extras = yr[0] || { opening: [], closing: [], investment_result: null, notes: '' };
  extras.investment_result = num(extras.investment_result);

  // Suggested closing balance: the last bank balance of the last uploaded month.
  const lastWithBalance = [...txns].reverse().find((t) => t.balance !== null);
  return { building, year, cats, months, txns, values, unclassified, budget, proposed, extras,
    lastBalance: lastWithBalance ? lastWithBalance.balance : null,
    lastMonth: months.length ? months[months.length - 1].month : null };
}

// Expense lines are stored as positive budgets and shown as negative numbers.
const signed = (cat, v) => (v === null || v === undefined ? null : (cat.kind === 'income' ? Math.abs(v) : -Math.abs(v)));

function sumMonths(vals) { return Object.values(vals || {}).reduce((a, b) => a + b, 0); }

/** Plain numbers for the web page. */
function summarize(data) {
  const lines = (kinds) => data.cats.filter((c) => kinds.includes(c.kind)).map((c) => {
    const vals = data.values[c.id] || {};
    const total = Math.round(sumMonths(vals) * 100) / 100;
    const budget = signed(c, data.budget[c.id]);
    const proposed = signed(c, data.proposed[c.id]);
    return { cat: c, vals, total, budget, proposed,
      usage: budget ? total / budget : null, change: budget && proposed !== null ? proposed / budget - 1 : null };
  });
  const totalOf = (ls) => {
    const vals = {};
    for (const l of ls) for (const [m, v] of Object.entries(l.vals)) vals[m] = (vals[m] || 0) + v;
    const total = ls.reduce((a, l) => a + l.total, 0);
    const budget = ls.reduce((a, l) => a + (l.budget || 0), 0);
    const proposed = ls.reduce((a, l) => a + (l.proposed || 0), 0);
    return { vals, total, budget, proposed, usage: budget ? total / budget : null, change: budget ? proposed / budget - 1 : null };
  };
  const income = lines(['income']);
  const expense = lines(['expense']);
  const project = lines(['project']);
  const incomeTotal = totalOf(income);
  const expenseTotal = totalOf([...expense, ...project]);
  const profit = {
    vals: Object.fromEntries([...Array(12)].map((_, i) => [i + 1, (incomeTotal.vals[i + 1] || 0) + (expenseTotal.vals[i + 1] || 0)])),
    total: incomeTotal.total + expenseTotal.total,
    budget: incomeTotal.budget + expenseTotal.budget,
    proposed: incomeTotal.proposed + expenseTotal.proposed,
  };
  profit.usage = profit.budget ? profit.total / profit.budget : null;
  return { income, expense, project, incomeTotal, expenseTotal, profit };
}

const MONTH_KEYS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const quoteSheet = (n) => `'${n.replace(/'/g, "''")}'`;
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/**
 * Builds the workbook: one tab per uploaded month (bank rows + classification
 * block), then the cumulative report tab whose month columns point at the
 * month tabs, like the building's own spreadsheet.
 */
async function buildWorkbook(data, t) {
  const sum = summarize(data);
  const wb = new ExcelJS.Workbook();
  const rtl = t('report.dir') === 'rtl';
  const money2 = '#,##0.00;-#,##0.00';
  const money0 = '#,##0;-#,##0';
  const bold = { bold: true };
  const monthRef = {}; // monthRef[month][catId] = "'ינואר'!D45"
  const monthTotals = {};
  const usedNames = new Set();

  for (const m of data.months) {
    let name = t(`months.${MONTH_KEYS[m.month - 1]}`);
    if (usedNames.has(name)) name = `${name} ${m.period}`;
    usedNames.add(name);
    const ws = wb.addWorksheet(name, { views: [{ rightToLeft: rtl }] });
    ws.columns = [{ width: 12 }, { width: 12 }, { width: 60 }, { width: 14 }, { width: 14 }, { width: 12 }, { width: 26 }];
    ws.getCell('A1').value = t('report.bankTitle');
    ws.getCell('A3').value = data.building.name;
    ws.getCell('A6').value = `${t(`months.${MONTH_KEYS[m.month - 1]}`)} ${m.period.slice(0, 4)}`;
    const header = ws.getRow(8);
    header.values = [t('report.col.date'), t('report.col.valueDate'), t('report.col.description'), t('report.col.amount'),
      t('report.col.balance'), t('report.col.reference'), t('report.col.category')];
    header.font = bold;
    const catName = Object.fromEntries(data.cats.map((c) => [c.id, c.name]));
    const rowsByCat = {};
    let r = 9;
    const mt = data.txns.filter((x) => x.upload_id === m.id);
    for (const x of mt) {
      const row = ws.getRow(r);
      row.values = [x.txn_date ? new Date(x.txn_date) : null, x.value_date ? new Date(x.value_date) : null, x.description,
        x.amount, x.balance, x.reference, x.category_id ? catName[x.category_id] : t('report.unclassified')];
      row.getCell(1).numFmt = 'dd/mm/yyyy'; row.getCell(2).numFmt = 'dd/mm/yyyy';
      row.getCell(4).numFmt = money2; row.getCell(5).numFmt = money2;
      if (x.category_id) (rowsByCat[x.category_id] = rowsByCat[x.category_id] || []).push(r);
      r++;
    }
    r += 4;
    monthRef[m.month] = {};
    const block = (titleKey, kinds, totalKey) => {
      ws.getCell(`C${r}`).value = t(titleKey); ws.getCell(`C${r}`).font = bold; r++;
      const first = r;
      for (const c of data.cats.filter((c) => kinds.includes(c.kind))) {
        ws.getCell(`C${r}`).value = c.name;
        const refs = rowsByCat[c.id];
        if (refs) {
          const result = (data.values[c.id] || {})[m.month] || 0;
          ws.getCell(`D${r}`).value = { formula: refs.map((x) => `D${x}`).join('+'), result };
          ws.getCell(`D${r}`).numFmt = money2;
          monthRef[m.month][c.id] = `${quoteSheet(name)}!D${r}`;
        }
        r++;
      }
      ws.getCell(`C${r}`).value = t(totalKey); ws.getCell(`C${r}`).font = bold;
      ws.getCell(`D${r}`).value = { formula: `SUM(D${first}:D${r - 1})` };
      ws.getCell(`D${r}`).numFmt = money2; ws.getCell(`D${r}`).font = bold;
      const totalCell = `D${r}`;
      r += 2;
      return totalCell;
    };
    const inc = block('report.income', ['income'], 'report.totalIncome');
    const exp = block('report.expenses', ['expense', 'project'], 'report.totalExpenses');
    ws.getCell(`C${r}`).value = t('report.totalProfit'); ws.getCell(`C${r}`).font = bold;
    ws.getCell(`D${r}`).value = { formula: `${inc}+${exp}` }; ws.getCell(`D${r}`).numFmt = money2; ws.getCell(`D${r}`).font = bold;
    monthTotals[m.month] = true;
  }

  // ---- Cumulative report tab ----
  const ws = wb.addWorksheet(t('report.sheetName'), { views: [{ rightToLeft: rtl }] });
  const widths = { A: 4.1, B: 31.6, C: 5.6, D: 11.9, E: 3, F: 10.3, G: 10.3, H: 10.3, I: 10.3, J: 10.3, K: 10.3, L: 10.3, M: 10.3, N: 10.3, O: 10.3, P: 10.3, Q: 10.3, R: 12, S: 11.6, T: 11, U: 10.7 };
  for (const [k, w] of Object.entries(widths)) ws.getColumn(k).width = w;
  const Y = data.year;
  const lastM = data.lastMonth;
  const title = (row, text) => {
    ws.mergeCells(`B${row}:U${row}`);
    const c = ws.getCell(`B${row}`); c.value = text; c.font = { bold: true, size: 14 }; c.alignment = { horizontal: 'center' };
  };
  title(2, `${t('report.vaad')} - ${data.building.name}${data.building.address ? ', ' + data.building.address : ''}`);
  title(3, lastM ? t('report.subtitle', { from: t('months.jan'), to: t(`months.${MONTH_KEYS[lastM - 1]}`), year: Y }) : t('report.subtitleEmpty', { year: Y }));
  title(4, t('report.andBudget', { year: Y + 1 }));

  const MCOL = 'FGHIJKLMNOPQ';
  const hdr = ws.getRow(6);
  hdr.getCell('C').value = t('report.note');
  hdr.getCell('D').value = t('report.budgetYear', { year: Y });
  MONTH_KEYS.forEach((k, i) => { hdr.getCell(MCOL[i]).value = t(`months.${k}`); });
  hdr.getCell('R').value = lastM ? t('report.ytd', { to: t(`monthsShort.${MONTH_KEYS[lastM - 1]}`), year: Y }) : t('report.ytdEmpty');
  hdr.getCell('S').value = t('report.usage');
  hdr.getCell('T').value = t('report.proposed', { year: Y + 1 });
  hdr.getCell('U').value = t('report.change');
  hdr.font = bold; hdr.alignment = { wrapText: true, vertical: 'middle', horizontal: 'center' }; hdr.height = 32;

  let r = 7;
  const fmtRow = (row) => {
    ['D', ...MCOL, 'R', 'T'].forEach((col) => { row.getCell(col).numFmt = money0; });
    row.getCell('S').numFmt = '0%'; row.getCell('U').numFmt = '0%';
  };
  const lineRow = (l) => {
    const row = ws.getRow(r);
    row.getCell('B').value = l.cat.name;
    if (l.cat.note_ref) row.getCell('C').value = `(${l.cat.note_ref})`;
    if (l.budget !== null) row.getCell('D').value = l.budget;
    for (let m = 1; m <= 12; m++) {
      const ref = monthRef[m] && monthRef[m][l.cat.id];
      if (ref) row.getCell(MCOL[m - 1]).value = { formula: ref, result: l.vals[m] };
    }
    row.getCell('R').value = { formula: `SUM(F${r}:Q${r})`, result: l.total };
    if (l.budget) row.getCell('S').value = { formula: `R${r}/D${r}`, result: l.usage };
    if (l.proposed !== null) row.getCell('T').value = l.proposed;
    if (l.budget && l.proposed !== null) row.getCell('U').value = { formula: `T${r}/D${r}-1`, result: l.change };
    fmtRow(row);
    r++;
  };
  const totalRow = (label, rangeRows) => {
    const row = ws.getRow(r);
    row.getCell('B').value = label;
    const ranges = rangeRows.filter(([a, b]) => b >= a);
    const f = (col) => (ranges.length ? ranges.map(([a, b]) => `SUM(${col}${a}:${col}${b})`).join('+') : '0');
    for (const col of ['D', ...MCOL, 'R', 'T']) row.getCell(col).value = { formula: f(col) };
    row.getCell('S').value = { formula: `IF(D${r}=0,"",R${r}/D${r})` };
    row.getCell('U').value = { formula: `IF(D${r}=0,"",T${r}/D${r}-1)` };
    row.font = bold; fmtRow(row);
    return r++;
  };
  const section = (label) => { ws.getCell(`B${r}`).value = label; ws.getCell(`B${r}`).font = { bold: true, underline: true }; r++; };

  section(t('report.currentIncome'));
  const i0 = r; sum.income.forEach(lineRow); const i1 = r - 1;
  const incRow = totalRow(t('report.totalCurrentIncome'), [[i0, i1]]);
  r++;
  section(t('report.currentExpenses'));
  const e0 = r; sum.expense.forEach(lineRow); const e1 = r - 1;
  r++;
  section(t('report.projects'));
  const p0 = r; sum.project.forEach(lineRow); const p1 = r - 1;
  r++;
  const expRow = totalRow(t('report.totalExpenses'), [[e0, e1], [p0, p1]]);
  const prof = ws.getRow(r);
  prof.getCell('B').value = t('report.profitCurrent');
  for (const col of ['D', ...MCOL, 'R', 'T']) prof.getCell(col).value = { formula: `${col}${incRow}+${col}${expRow}` };
  prof.getCell('S').value = { formula: `IF(D${r}=0,"",R${r}/D${r})` };
  prof.font = bold; fmtRow(prof);
  const profRow = r;
  r += 4;

  // Balances
  const ex = data.extras;
  const balanceBlock = (label, lines) => {
    ws.getCell(`B${r}`).value = label; ws.getCell(`B${r}`).font = { bold: true, underline: true }; r++;
    const s0 = r;
    for (const l of lines) { ws.getCell(`B${r}`).value = l.label; ws.getCell(`D${r}`).value = Number(l.amount) || 0; ws.getCell(`D${r}`).numFmt = money0; r++; }
    ws.getCell(`B${r}`).value = t('report.total'); ws.getCell(`B${r}`).font = bold;
    ws.getCell(`D${r}`).value = lines.length ? { formula: `SUM(D${s0}:D${r - 1})` } : 0; ws.getCell(`D${r}`).numFmt = money0; ws.getCell(`D${r}`).font = bold;
    r += 2;
  };
  balanceBlock(t('report.openingBalances', { date: `1.1.${String(Y).slice(2)}` }), ex.opening || []);
  ws.getCell(`B${r}`).value = t('report.profitCurrentShort'); ws.getCell(`D${r}`).value = { formula: `R${profRow}` }; ws.getCell(`D${r}`).numFmt = money0; r++;
  ws.getCell(`B${r}`).value = t('report.profitInvestment'); ws.getCell(`D${r}`).value = ex.investment_result || 0; ws.getCell(`D${r}`).numFmt = money0; r += 2;
  const closeDate = lastM ? `${lastDay(Y, lastM)}.${lastM}.${String(Y).slice(2)}` : '';
  balanceBlock(t('report.closingBalances', { date: closeDate }), ex.closing || []);

  // Notes
  const notes = String(ex.notes || '').split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
  if (notes.length) {
    r++;
    ws.getCell(`B${r}`).value = t('report.notes'); ws.getCell(`B${r}`).font = { bold: true, underline: true }; r++;
    notes.forEach((n, i) => {
      ws.getCell(`A${r}`).value = `(${i + 1})`;
      for (const line of n.split('\n')) { ws.getCell(`B${r}`).value = line.trim(); r++; }
      r++;
    });
  }
  return wb.xlsx.writeBuffer();
}

module.exports = { loadYear, summarize, buildWorkbook, MONTH_KEYS };
