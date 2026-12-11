const crypto = require('crypto');
const db = require('../db');

async function loadUser(req, res, next) {
  req.user = null;
  if (req.session.userId) {
    const { rows } = await db.query(
      `SELECT u.id, u.email, u.name, u.gender, u.role, u.building_id, u.lang, b.name AS building_name
         FROM users u LEFT JOIN buildings b ON b.id = u.building_id WHERE u.id = $1`,
      [req.session.userId]
    );
    req.user = rows[0] || null;
    if (!req.user) delete req.session.userId;
  }
  res.locals.user = req.user;
  next();
}

function requireLogin(req, res, next) {
  if (!req.user) return res.redirect('/login');
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect('/login');
  if (req.user.role !== 'admin') return res.status(403).render('error', { message: req.t('errors.forbidden') });
  next();
}

// Admins may see every building; a user only their own.
function canAccessBuilding(user, buildingId) {
  return user && (user.role === 'admin' || Number(user.building_id) === Number(buildingId));
}

function csrf(req, res, next) {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.csrf = req.session.csrf;
  next();
}

function checkCsrf(req, res, next) {
  const token = (req.body && req.body._csrf) || req.get('x-csrf-token');
  if (!token || token !== req.session.csrf) {
    return res.status(403).render('error', { message: req.t('errors.csrf') });
  }
  next();
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

module.exports = { loadUser, requireLogin, requireAdmin, canAccessBuilding, csrf, checkCsrf, sha256 };
