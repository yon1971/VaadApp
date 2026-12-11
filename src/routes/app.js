const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireLogin, canAccessBuilding, checkCsrf } = require('../lib/auth');
const { parseBankFile, buildResult, resultToWorkbook } = require('../lib/excel');

const router = express.Router();
// Only numeric ids; anything else falls through to 404.
router.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : next('route')));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const GENDERS = ['male', 'female', 'none'];

router.get('/', requireLogin, (req, res) => {
  if (req.user.role === 'admin') return res.redirect('/admin');
  if (!req.user.building_id) return res.render('pending');
  res.redirect(`/buildings/${req.user.building_id}`);
});

router.get('/profile', requireLogin, (req, res) => res.render('profile', { error: null, saved: false }));

router.post('/profile', requireLogin, checkCsrf, async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    const gender = GENDERS.includes(req.body.gender) ? req.body.gender : 'none';
    const lang = ['he', 'en'].includes(req.body.lang) ? req.body.lang : req.lang;
    if (!name) return res.status(400).render('profile', { error: req.t('auth.nameRequired'), saved: false });
    if (req.body.password) {
      const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
      if (!(await bcrypt.compare(String(req.body.currentPassword || ''), rows[0].password_hash))) {
        return res.status(400).render('profile', { error: req.t('profile.wrongCurrentPassword'), saved: false });
      }
      if (req.body.password.length < 8) return res.status(400).render('profile', { error: req.t('auth.passwordTooShort'), saved: false });
      await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [await bcrypt.hash(req.body.password, 12), req.user.id]);
    }
    await db.query('UPDATE users SET name = $1, gender = $2, lang = $3 WHERE id = $4', [name, gender, lang, req.user.id]);
    res.cookie('lang', lang, { maxAge: 365 * 24 * 3600 * 1000, sameSite: 'lax' });
    res.redirect('/profile?saved=1');
  } catch (e) { next(e); }
});

async function loadBuilding(req, res, next) {
  try {
    if (!canAccessBuilding(req.user, req.params.id)) return res.status(403).render('error', { message: req.t('errors.forbidden') });
    const { rows } = await db.query('SELECT * FROM buildings WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).render('error', { message: req.t('errors.notFound') });
    req.building = rows[0];
    next();
  } catch (e) { next(e); }
}

router.get('/buildings/:id', requireLogin, loadBuilding, async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT up.id, up.period, up.filename, up.created_at, jsonb_array_length(up.rows) AS row_count, u.name AS uploader
         FROM uploads up LEFT JOIN users u ON u.id = up.uploaded_by
        WHERE up.building_id = $1 ORDER BY up.period DESC, up.created_at DESC`,
      [req.building.id]);
    res.render('building', { building: req.building, uploads: rows, error: req.query.error || null });
  } catch (e) { next(e); }
});

router.post('/buildings/:id/uploads', requireLogin, loadBuilding, upload.single('file'), checkCsrf, async (req, res, next) => {
  try {
    const period = String(req.body.period || '');
    const back = `/buildings/${req.building.id}`;
    if (!/^\d{4}-\d{2}$/.test(period)) return res.redirect(`${back}?error=period`);
    if (!req.file || !/\.xlsx$/i.test(req.file.originalname)) return res.redirect(`${back}?error=file`);
    let parsed;
    try { parsed = await parseBankFile(req.file.buffer); } catch (e) { return res.redirect(`${back}?error=parse`); }
    const result = buildResult(parsed);
    const { rows } = await db.query(
      `INSERT INTO uploads (building_id, period, filename, uploaded_by, headers, rows, result)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [req.building.id, period, req.file.originalname, req.user.id,
        JSON.stringify(parsed.headers), JSON.stringify(parsed.rows), JSON.stringify(result)]);
    res.redirect(`/uploads/${rows[0].id}`);
  } catch (e) { next(e); }
});

async function loadUpload(req, res, next) {
  try {
    const { rows } = await db.query(
      'SELECT up.*, b.name AS building_name FROM uploads up JOIN buildings b ON b.id = up.building_id WHERE up.id = $1',
      [req.params.id]);
    const up = rows[0];
    if (!up) return res.status(404).render('error', { message: req.t('errors.notFound') });
    if (!canAccessBuilding(req.user, up.building_id)) return res.status(403).render('error', { message: req.t('errors.forbidden') });
    req.upload = up;
    next();
  } catch (e) { next(e); }
}

router.get('/uploads/:id', requireLogin, loadUpload, (req, res) => {
  res.render('upload', { up: req.upload, result: req.upload.result || { headers: req.upload.headers, rows: req.upload.rows } });
});

router.get('/uploads/:id/export.xlsx', requireLogin, loadUpload, async (req, res, next) => {
  try {
    const up = req.upload;
    const buf = await resultToWorkbook(up.result || { headers: up.headers, rows: up.rows },
      { title: `${up.building_name} ${up.period}`, rtl: req.lang === 'he' });
    const fname = `${up.building_name}-${up.period}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="vaadapp-${up.period}.xlsx"; filename*=UTF-8''${encodeURIComponent(fname)}`);
    res.send(Buffer.from(buf));
  } catch (e) { next(e); }
});

router.post('/uploads/:id/delete', requireLogin, loadUpload, checkCsrf, async (req, res, next) => {
  try {
    await db.query('DELETE FROM uploads WHERE id = $1', [req.upload.id]);
    res.redirect(`/buildings/${req.upload.building_id}`);
  } catch (e) { next(e); }
});

module.exports = router;
