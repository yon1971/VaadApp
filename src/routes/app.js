const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireLogin, canAccessBuilding, checkCsrf } = require('../lib/auth');
const { parseWorkbook } = require('../lib/bank');
const { listCategories, categoryForLabel, buildClassifier } = require('../lib/categories');
const { loadYear, summarize, buildWorkbook, MONTH_KEYS } = require('../lib/report');

const router = express.Router();
// Only numeric ids; anything else falls through to 404.
router.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : next('route')));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const GENDERS = ['male', 'female', 'none'];
const KINDS = ['income', 'expense', 'project', 'transfer'];

router.get('/', requireLogin, (req, res) => {
  if (req.user.role === 'admin') return res.redirect('/admin');
  if (!req.user.building_id) return res.render('pending');
  res.redirect(`/buildings/${req.user.building_id}`);
});

// ---------- profile ----------
router.get('/profile', requireLogin, (req, res) => res.render('profile', { error: null }));

router.post('/profile', requireLogin, checkCsrf, async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    const gender = GENDERS.includes(req.body.gender) ? req.body.gender : 'none';
    const lang = ['he', 'en'].includes(req.body.lang) ? req.body.lang : req.lang;
    if (!name) return res.status(400).render('profile', { error: req.t('auth.nameRequired') });
    if (req.body.password) {
      const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
      if (!(await bcrypt.compare(String(req.body.currentPassword || ''), rows[0].password_hash))) {
        return res.status(400).render('profile', { error: req.t('profile.wrongCurrentPassword') });
      }
      if (req.body.password.length < 8) return res.status(400).render('profile', { error: req.t('auth.passwordTooShort') });
      await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [await bcrypt.hash(req.body.password, 12), req.user.id]);
    }
    await db.query('UPDATE users SET name = $1, gender = $2, lang = $3 WHERE id = $4', [name, gender, lang, req.user.id]);
    res.cookie('lang', lang, { maxAge: 365 * 24 * 3600 * 1000, sameSite: 'lax' });
    res.redirect('/profile?saved=1');
  } catch (e) { next(e); }
});

// ---------- building ----------
async function loadBuilding(req, res, next) {
  try {
    if (!canAccessBuilding(req.user, req.params.id)) return res.status(403).render('error', { message: req.t('errors.forbidden') });
    const { rows } = await db.query('SELECT * FROM buildings WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).render('error', { message: req.t('errors.notFound') });
    req.building = rows[0];
    res.locals.building = rows[0];
    next();
  } catch (e) { next(e); }
}

const currentYear = () => new Date().getFullYear();
async function yearsFor(buildingId) {
  const { rows } = await db.query(
    "SELECT DISTINCT substr(period, 1, 4)::int AS y FROM uploads WHERE building_id = $1 ORDER BY y DESC", [buildingId]);
  const ys = rows.map((r) => r.y);
  if (!ys.includes(currentYear())) ys.unshift(currentYear());
  return ys.sort((a, b) => b - a);
}
function pickYear(req, years) {
  const y = Number(req.query.year);
  if (y >= 2000 && y <= 2100) return y;
  return years.find((x) => x <= currentYear()) || currentYear();
}

router.get('/buildings/:id', requireLogin, loadBuilding, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT up.id, up.period, up.filename, up.sheet_name, up.created_at, u.name AS uploader,
              count(t.id)::int AS txn_count, count(t.id) FILTER (WHERE t.category_id IS NULL)::int AS unclassified
         FROM uploads up LEFT JOIN users u ON u.id = up.uploaded_by LEFT JOIN transactions t ON t.upload_id = up.id
        WHERE up.building_id = $1 GROUP BY up.id, u.name ORDER BY up.period DESC`,
      [req.building.id]);
    res.render('building', { uploads: rows, tab: 'months', flash: req.query.flash || null, error: req.query.error || null,
      imported: req.query.imported || '', skipped: req.query.skipped || '' });
  } catch (e) { next(e); }
});

router.post('/buildings/:id/uploads', requireLogin, loadBuilding, upload.single('file'), checkCsrf, async (req, res, next) => {
  const back = `/buildings/${req.building.id}`;
  try {
    if (!req.file || !/\.xlsx$/i.test(req.file.originalname)) return res.redirect(`${back}?error=file`);
    let months;
    try { months = await parseWorkbook(req.file.buffer); } catch (e) { return res.redirect(`${back}?error=parse`); }
    if (!months.length && !months.report) return res.redirect(`${back}?error=parse`);
    const forced = /^\d{4}-\d{2}$/.test(req.body.period || '') ? req.body.period : null;
    if (forced && months.length === 1) months[0].period = forced;

    const cats = await listCategories(req.building.id);
    // Classifier is built from history before old copies of these months are removed.
    const classify = await buildClassifier(req.building.id, cats);
    const imported = []; const skipped = [];
    const seen = new Set();
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      for (const m of months) {
        if (!m.period || seen.has(m.period)) { skipped.push(m.sheetName); continue; }
        seen.add(m.period);
        // Re-uploading a month replaces it.
        await client.query('DELETE FROM uploads WHERE building_id = $1 AND period = $2', [req.building.id, m.period]);
        const { rows } = await client.query(
          'INSERT INTO uploads (building_id, period, filename, uploaded_by, sheet_name) VALUES ($1,$2,$3,$4,$5) RETURNING id',
          [req.building.id, m.period, req.file.originalname, req.user.id, m.sheetName]);
        const uploadId = rows[0].id;
        // Rows that the sheet itself already classified (summary block under the bank rows).
        const fromSheet = new Map();
        for (const s of m.summary) {
          if (!s.rows.length) continue;
          const cat = await categoryForLabel(req.building.id, cats, s.label, s.section);
          for (const rn of s.rows) fromSheet.set(rn, cat.id);
        }
        let line = 0;
        for (const x of m.txns) {
          let categoryId = null; let by = null;
          if (fromSheet.has(x.rowNumber)) { categoryId = fromSheet.get(x.rowNumber); by = 'sheet'; }
          else ({ categoryId, by } = classify(x));
          await client.query(
            `INSERT INTO transactions (upload_id, building_id, line_no, txn_date, value_date, description, amount, balance, reference, category_id, classified_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [uploadId, req.building.id, ++line, x.txnDate, x.valueDate, x.description, x.amount, x.balance, x.reference, categoryId, by]);
        }
        imported.push(m.period);
      }
      if (months.report && months.report.year) await applyReportSheet(client, req.building.id, cats, months.report);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    if (imported.length === 1 && !skipped.length && !months.report) {
      const { rows } = await db.query('SELECT id FROM uploads WHERE building_id = $1 AND period = $2', [req.building.id, imported[0]]);
      return res.redirect(`/months/${rows[0].id}?flash=uploaded`);
    }
    res.redirect(`${back}?flash=imported&imported=${encodeURIComponent(imported.join(', '))}&skipped=${encodeURIComponent(skipped.join(', '))}`);
  } catch (e) { next(e); }
});

// Budgets, balances and notes from an uploaded cumulative report tab.
async function applyReportSheet(client, buildingId, cats, rep) {
  for (const l of rep.lines) {
    const cat = await categoryForLabel(buildingId, cats, l.name, l.section);
    if (l.noteRef) await client.query('UPDATE categories SET note_ref = $1 WHERE id = $2', [l.noteRef, cat.id]);
    for (const [amount, y] of [[l.budget, rep.year], [l.proposed, rep.year + 1]]) {
      if (amount === null || amount === undefined) continue;
      await client.query(
        `INSERT INTO budgets (building_id, category_id, year, amount) VALUES ($1,$2,$3,$4)
         ON CONFLICT (category_id, year) DO UPDATE SET amount = EXCLUDED.amount`, [buildingId, cat.id, y, Math.abs(amount)]);
    }
  }
  await client.query(
    `INSERT INTO year_reports (building_id, year, opening, closing, investment_result, notes) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (building_id, year) DO UPDATE SET opening = EXCLUDED.opening, closing = EXCLUDED.closing,
       investment_result = EXCLUDED.investment_result, notes = EXCLUDED.notes`,
    [buildingId, rep.year, JSON.stringify(rep.opening), JSON.stringify(rep.closing), rep.investment, rep.notes.join('\n\n')]);
}

// ---------- one month ----------
async function loadMonth(req, res, next) {
  try {
    const { rows } = await db.query(
      'SELECT up.*, b.name AS building_name FROM uploads up JOIN buildings b ON b.id = up.building_id WHERE up.id = $1', [req.params.id]);
    const up = rows[0];
    if (!up) return res.status(404).render('error', { message: req.t('errors.notFound') });
    if (!canAccessBuilding(req.user, up.building_id)) return res.status(403).render('error', { message: req.t('errors.forbidden') });
    req.month = up;
    const b = await db.query('SELECT * FROM buildings WHERE id = $1', [up.building_id]);
    req.building = b.rows[0];
    res.locals.building = b.rows[0];
    next();
  } catch (e) { next(e); }
}

router.get('/months/:id', requireLogin, loadMonth, async (req, res, next) => {
  try {
    const cats = await listCategories(req.building.id);
    const { rows: txns } = await db.query('SELECT * FROM transactions WHERE upload_id = $1 ORDER BY line_no', [req.month.id]);
    const totals = {};
    for (const x of txns) if (x.category_id) totals[x.category_id] = (totals[x.category_id] || 0) + Number(x.amount);
    const m = Number(req.month.period.slice(5, 7));
    res.render('month', { up: req.month, txns, cats, totals, monthKey: MONTH_KEYS[m - 1], flash: req.query.flash || null, tab: 'months' });
  } catch (e) { next(e); }
});

router.post('/months/:id', requireLogin, loadMonth, checkCsrf, async (req, res, next) => {
  try {
    const cats = await listCategories(req.building.id);
    const valid = new Set(cats.map((c) => String(c.id)));
    const { rows: txns } = await db.query('SELECT id, category_id FROM transactions WHERE upload_id = $1', [req.month.id]);
    for (const x of txns) {
      const v = req.body[`cat_${x.id}`];
      if (v === undefined) continue;
      const newId = valid.has(v) ? Number(v) : null;
      if (newId !== x.category_id) {
        await db.query("UPDATE transactions SET category_id = $1, classified_by = 'manual' WHERE id = $2", [newId, x.id]);
      }
    }
    res.redirect(`/months/${req.month.id}?flash=saved`);
  } catch (e) { next(e); }
});

router.post('/months/:id/delete', requireLogin, loadMonth, checkCsrf, async (req, res, next) => {
  try {
    await db.query('DELETE FROM uploads WHERE id = $1', [req.month.id]);
    res.redirect(`/buildings/${req.building.id}?flash=deleted`);
  } catch (e) { next(e); }
});

// ---------- categories & budgets ----------
router.get('/buildings/:id/categories', requireLogin, loadBuilding, async (req, res, next) => {
  try {
    const years = await yearsFor(req.building.id);
    const year = pickYear(req, years);
    const cats = await listCategories(req.building.id);
    const { rows } = await db.query('SELECT category_id, year, amount FROM budgets WHERE building_id = $1 AND year IN ($2,$3)',
      [req.building.id, year, year + 1]);
    const budget = {}; const proposed = {};
    for (const r of rows) (r.year === year ? budget : proposed)[r.category_id] = Number(r.amount);
    res.render('categories', { cats, year, years, budget, proposed, kinds: KINDS, tab: 'categories', flash: req.query.flash || null });
  } catch (e) { next(e); }
});

const parseAmount = (v) => {
  const s = String(v || '').replace(/[,\s₪]/g, '');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.abs(n) : null;
};

router.post('/buildings/:id/categories', requireLogin, loadBuilding, checkCsrf, async (req, res, next) => {
  try {
    const year = Number(req.body.year);
    const cats = await listCategories(req.building.id);
    for (const c of cats) {
      const p = (k) => req.body[`${k}_${c.id}`];
      if (p('name') === undefined) continue;
      if (p('delete') === 'on') { await db.query('DELETE FROM categories WHERE id = $1', [c.id]); continue; }
      const kind = KINDS.includes(p('kind')) ? p('kind') : c.kind;
      const noteRef = /^\d+$/.test(String(p('note') || '').trim()) ? Number(p('note')) : null;
      await db.query(
        'UPDATE categories SET name = $1, kind = $2, sort = $3, note_ref = $4, keywords = $5 WHERE id = $6',
        [String(p('name')).trim() || c.name, kind, Number(p('sort')) || c.sort, noteRef, String(p('keywords') || '').trim(), c.id]);
      for (const [key, y] of [['budget', year], ['proposed', year + 1]]) {
        const amt = parseAmount(p(key));
        if (amt === null) await db.query('DELETE FROM budgets WHERE category_id = $1 AND year = $2', [c.id, y]);
        else await db.query(
          `INSERT INTO budgets (building_id, category_id, year, amount) VALUES ($1,$2,$3,$4)
           ON CONFLICT (category_id, year) DO UPDATE SET amount = EXCLUDED.amount`, [req.building.id, c.id, y, amt]);
      }
    }
    const newName = String(req.body.new_name || '').trim();
    if (newName) {
      const kind = KINDS.includes(req.body.new_kind) ? req.body.new_kind : 'expense';
      const sort = Math.max(0, ...cats.filter((c) => c.kind === kind).map((c) => c.sort)) + 10;
      await db.query('INSERT INTO categories (building_id, name, kind, sort, keywords) VALUES ($1,$2,$3,$4,$5)',
        [req.building.id, newName, kind, sort, String(req.body.new_keywords || '').trim()]);
    }
    if (req.body.reclassify === 'on') {
      const fresh = await listCategories(req.building.id);
      const classify = await buildClassifier(req.building.id, fresh);
      const { rows } = await db.query(
        "SELECT id, description, amount FROM transactions WHERE building_id = $1 AND category_id IS NULL", [req.building.id]);
      for (const x of rows) {
        const r = classify({ description: x.description, amount: Number(x.amount) });
        if (r.categoryId) await db.query('UPDATE transactions SET category_id = $1, classified_by = $2 WHERE id = $3', [r.categoryId, r.by, x.id]);
      }
    }
    res.redirect(`/buildings/${req.building.id}/categories?year=${year}&flash=saved`);
  } catch (e) { next(e); }
});

// ---------- yearly report ----------
router.get('/buildings/:id/report', requireLogin, loadBuilding, async (req, res, next) => {
  try {
    const years = await yearsFor(req.building.id);
    const year = pickYear(req, years);
    const data = await loadYear(req.building, year);
    res.render('report', { data, s: summarize(data), year, years, monthKeys: MONTH_KEYS, tab: 'report', flash: req.query.flash || null });
  } catch (e) { next(e); }
});

const parseLines = (labels, amounts) => {
  const L = [].concat(labels || []); const A = [].concat(amounts || []);
  return L.map((label, i) => ({ label: String(label || '').trim(), amount: Number(String(A[i] || '').replace(/[,\s₪]/g, '')) || 0 }))
    .filter((l) => l.label);
};

router.post('/buildings/:id/report', requireLogin, loadBuilding, checkCsrf, async (req, res, next) => {
  try {
    const year = Number(req.body.year);
    const inv = String(req.body.investment_result || '').replace(/[,\s₪]/g, '');
    await db.query(
      `INSERT INTO year_reports (building_id, year, opening, closing, investment_result, notes) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (building_id, year) DO UPDATE SET opening = EXCLUDED.opening, closing = EXCLUDED.closing,
         investment_result = EXCLUDED.investment_result, notes = EXCLUDED.notes`,
      [req.building.id, year,
        JSON.stringify(parseLines(req.body.opening_label, req.body.opening_amount)),
        JSON.stringify(parseLines(req.body.closing_label, req.body.closing_amount)),
        inv === '' || !Number.isFinite(Number(inv)) ? null : Number(inv),
        String(req.body.notes || '').slice(0, 10000)]);
    res.redirect(`/buildings/${req.building.id}/report?year=${year}&flash=saved#extras`);
  } catch (e) { next(e); }
});

router.get('/buildings/:id/report.xlsx', requireLogin, loadBuilding, async (req, res, next) => {
  try {
    const years = await yearsFor(req.building.id);
    const year = pickYear(req, years);
    const data = await loadYear(req.building, year);
    const buf = await buildWorkbook(data, req.t);
    const fname = `${req.building.name} ${year}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="vaadapp-${year}.xlsx"; filename*=UTF-8''${encodeURIComponent(fname)}`);
    res.send(Buffer.from(buf));
  } catch (e) { next(e); }
});

module.exports = router;
