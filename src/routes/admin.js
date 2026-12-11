const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireAdmin, checkCsrf } = require('../lib/auth');

const router = express.Router();
// Only numeric ids; anything else falls through to 404.
router.param('id', (req, res, next, id) => (/^\d+$/.test(id) ? next() : next('route')));
router.use(requireAdmin);
const GENDERS = ['male', 'female', 'none'];

router.get('/', async (req, res, next) => {
  try {
    const buildings = (await db.query(
      `SELECT b.*, (SELECT count(*) FROM users u WHERE u.building_id = b.id) AS user_count,
              (SELECT max(period) FROM uploads up WHERE up.building_id = b.id) AS last_period
         FROM buildings b ORDER BY b.name`)).rows;
    const users = (await db.query(
      `SELECT u.id, u.email, u.name, u.gender, u.role, u.building_id, b.name AS building_name
         FROM users u LEFT JOIN buildings b ON b.id = u.building_id ORDER BY u.building_id NULLS FIRST, u.name`)).rows;
    res.render('admin/index', { buildings, users, error: req.query.error || null, notice: req.query.notice || null });
  } catch (e) { next(e); }
});

router.post('/buildings', checkCsrf, async (req, res, next) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.redirect('/admin?error=buildingName');
    await db.query('INSERT INTO buildings (name, address) VALUES ($1,$2)', [name, String(req.body.address || '').trim() || null]);
    res.redirect('/admin?notice=buildingCreated');
  } catch (e) { next(e); }
});

router.post('/buildings/:id/delete', checkCsrf, async (req, res, next) => {
  try {
    await db.query('DELETE FROM buildings WHERE id = $1', [req.params.id]);
    res.redirect('/admin?notice=buildingDeleted');
  } catch (e) { next(e); }
});

router.post('/users', checkCsrf, async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const name = String(req.body.name || '').trim();
    const password = String(req.body.password || '');
    const role = req.body.role === 'admin' ? 'admin' : 'user';
    const gender = GENDERS.includes(req.body.gender) ? req.body.gender : 'none';
    const buildingId = req.body.building_id ? Number(req.body.building_id) : null;
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.redirect('/admin?error=userFields');
    if (password.length < 8) return res.redirect('/admin?error=passwordTooShort');
    const exists = await db.query('SELECT 1 FROM users WHERE email = $1', [email]);
    if (exists.rowCount) return res.redirect('/admin?error=emailTaken');
    await db.query(
      'INSERT INTO users (email, password_hash, name, gender, role, building_id) VALUES ($1,$2,$3,$4,$5,$6)',
      [email, await bcrypt.hash(password, 12), name, gender, role, buildingId]);
    res.redirect('/admin?notice=userCreated');
  } catch (e) { next(e); }
});

router.post('/users/:id', checkCsrf, async (req, res, next) => {
  try {
    const buildingId = req.body.building_id ? Number(req.body.building_id) : null;
    const role = req.body.role === 'admin' ? 'admin' : 'user';
    if (Number(req.params.id) === req.user.id && role !== 'admin') return res.redirect('/admin?error=selfDemote');
    await db.query('UPDATE users SET building_id = $1, role = $2 WHERE id = $3', [buildingId, role, req.params.id]);
    res.redirect('/admin?notice=userUpdated');
  } catch (e) { next(e); }
});

router.post('/users/:id/delete', checkCsrf, async (req, res, next) => {
  try {
    if (Number(req.params.id) === req.user.id) return res.redirect('/admin?error=selfDelete');
    await db.query('DELETE FROM users WHERE id = $1', [req.params.id]);
    res.redirect('/admin?notice=userDeleted');
  } catch (e) { next(e); }
});

module.exports = router;
