const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { rateLimit } = require('express-rate-limit');
const db = require('../db');
const { checkCsrf, sha256 } = require('../lib/auth');
const { sendMail } = require('../lib/mailer');
const { translate } = require('../lib/i18n');

const router = express.Router();
const GENDERS = ['male', 'female', 'none'];
const REMEMBER_MS = 30 * 24 * 3600 * 1000;
const RESET_MINUTES = 30;
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const normEmail = (e) => String(e || '').trim().toLowerCase();
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

function startSession(req, user, remember, cb) {
  req.session.regenerate((err) => {
    if (err) return cb(err);
    req.session.userId = user.id;
    if (remember) req.session.cookie.maxAge = REMEMBER_MS;
    else req.session.cookie.expires = false; // browser-session cookie
    if (user.lang) req.res.cookie('lang', user.lang, { maxAge: 365 * 24 * 3600 * 1000, sameSite: 'lax' });
    req.session.save(cb);
  });
}

router.get('/login', (req, res) => {
  if (req.user) return res.redirect('/');
  res.render('login', { error: null, email: '', notice: req.query.notice || null });
});

router.post('/login', limiter, checkCsrf, async (req, res, next) => {
  try {
    const email = normEmail(req.body.email);
    const { rows } = await db.query('SELECT * FROM users WHERE email = $1', [email]);
    const user = rows[0];
    const ok = user && (await bcrypt.compare(String(req.body.password || ''), user.password_hash));
    if (!ok) return res.status(401).render('login', { error: req.t('auth.invalidCredentials'), email, notice: null });
    startSession(req, user, req.body.remember === 'on', (err) => (err ? next(err) : res.redirect('/')));
  } catch (e) { next(e); }
});

router.get('/signup', (req, res) => {
  if (req.user) return res.redirect('/');
  res.render('signup', { error: null, form: {} });
});

router.post('/signup', limiter, checkCsrf, async (req, res, next) => {
  try {
    const form = { name: String(req.body.name || '').trim(), email: normEmail(req.body.email), gender: req.body.gender };
    const password = String(req.body.password || '');
    let error = null;
    if (!form.name) error = req.t('auth.nameRequired');
    else if (!validEmail(form.email)) error = req.t('auth.invalidEmail');
    else if (password.length < 8) error = req.t('auth.passwordTooShort');
    else if (password !== req.body.password2) error = req.t('auth.passwordMismatch');
    if (!GENDERS.includes(form.gender)) form.gender = 'none';
    if (!error) {
      const exists = await db.query('SELECT 1 FROM users WHERE email = $1', [form.email]);
      if (exists.rowCount) error = req.t('auth.emailTaken');
    }
    if (error) return res.status(400).render('signup', { error, form });
    const hash = await bcrypt.hash(password, 12);
    const { rows } = await db.query(
      'INSERT INTO users (email, password_hash, name, gender, lang) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [form.email, hash, form.name, form.gender, req.lang]
    );
    startSession(req, rows[0], req.body.remember === 'on', (err) => (err ? next(err) : res.redirect('/')));
  } catch (e) { next(e); }
});

router.post('/logout', checkCsrf, (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('vaad.sid');
    res.redirect('/login');
  });
});

router.get('/forgot', (req, res) => res.render('forgot', { sent: false, email: '' }));

router.post('/forgot', limiter, checkCsrf, async (req, res, next) => {
  try {
    const email = normEmail(req.body.email);
    const { rows } = await db.query('SELECT * FROM users WHERE email = $1', [email]);
    const user = rows[0];
    if (user) {
      const token = crypto.randomBytes(32).toString('hex');
      const code = String(crypto.randomInt(100000, 1000000));
      await db.query('UPDATE password_resets SET used = true WHERE user_id = $1 AND used = false', [user.id]);
      await db.query(
        `INSERT INTO password_resets (user_id, token_hash, code_hash, expires_at)
         VALUES ($1,$2,$3, now() + interval '${RESET_MINUTES} minutes')`,
        [user.id, sha256(token), sha256(code)]
      );
      const base = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
      const link = `${base}/reset?token=${token}&lang=${user.lang}`;
      const t = (k, p) => translate(user.lang, user.gender, k, p);
      const params = { name: user.name, link, code, minutes: RESET_MINUTES };
      await sendMail({
        to: user.email,
        subject: t('email.resetSubject'),
        text: t('email.resetText', params),
        html: `<div dir="${user.lang === 'he' ? 'rtl' : 'ltr'}">${t('email.resetHtml', { ...params, name: escapeHtml(user.name) })}</div>`,
      });
    }
    // Same answer either way, so the form doesn't reveal which emails exist.
    res.render('forgot', { sent: true, email });
  } catch (e) { next(e); }
});

async function findReset({ token, email, code }) {
  if (token) {
    const { rows } = await db.query(
      'SELECT * FROM password_resets WHERE token_hash = $1 AND used = false AND expires_at > now()', [sha256(token)]);
    return rows[0];
  }
  if (email && code) {
    const { rows } = await db.query(
      `SELECT pr.* FROM password_resets pr JOIN users u ON u.id = pr.user_id
        WHERE u.email = $1 AND pr.code_hash = $2 AND pr.used = false AND pr.expires_at > now()`,
      [normEmail(email), sha256(String(code).trim())]);
    return rows[0];
  }
  return null;
}

router.get('/reset', (req, res) => {
  res.render('reset', { token: req.query.token || '', email: req.query.email || '', error: null });
});

router.post('/reset', limiter, checkCsrf, async (req, res, next) => {
  try {
    const { token, email, code } = req.body;
    const password = String(req.body.password || '');
    const view = { token: token || '', email: email || '' };
    if (password.length < 8) return res.status(400).render('reset', { ...view, error: req.t('auth.passwordTooShort') });
    if (password !== req.body.password2) return res.status(400).render('reset', { ...view, error: req.t('auth.passwordMismatch') });
    const reset = await findReset({ token, email, code });
    if (!reset) return res.status(400).render('reset', { ...view, error: req.t('auth.resetInvalid') });
    await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [await bcrypt.hash(password, 12), reset.user_id]);
    await db.query('UPDATE password_resets SET used = true WHERE user_id = $1', [reset.user_id]);
    res.redirect('/login?notice=passwordReset');
  } catch (e) { next(e); }
});

module.exports = router;
