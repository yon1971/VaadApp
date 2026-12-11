const path = require('path');
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const db = require('./db');
const i18n = require('./lib/i18n');
const { loadUser, csrf } = require('./lib/auth');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1);

app.use(helmet({ contentSecurityPolicy: { directives: { 'script-src': ["'self'"] } } }));
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());

if (!process.env.SESSION_SECRET) console.warn('SESSION_SECRET is not set; using an insecure development secret.');
app.use(session({
  store: new PgSession({ pool: db.pool, createTableIfMissing: true }),
  name: 'vaad.sid',
  secret: process.env.SESSION_SECRET || 'dev-only-secret',
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' },
}));

app.use((req, res, next) => loadUser(req, res, next).catch(next));
app.use(i18n.middleware);
app.use(csrf);
app.use((req, res, next) => { res.locals.path = req.path; res.locals.query = req.query; next(); });

app.use(require('./routes/auth'));
app.use('/admin', require('./routes/admin'));
app.use(require('./routes/app'));

app.use((req, res) => res.status(404).render('error', { message: req.t('errors.notFound') }));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error(err);
  const t = req.t || ((k) => k);
  const message = err.code === 'LIMIT_FILE_SIZE' ? t('upload.errors.tooBig') : t('errors.server');
  res.status(500).render('error', { message });
});

async function ensureAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) return;
  const { rowCount } = await db.query("SELECT 1 FROM users WHERE role = 'admin'");
  if (rowCount) return;
  const existing = await db.query('SELECT id FROM users WHERE email = $1', [email]);
  if (existing.rowCount) {
    await db.query("UPDATE users SET role = 'admin' WHERE email = $1", [email]);
  } else {
    await db.query(
      "INSERT INTO users (email, password_hash, name, role) VALUES ($1,$2,$3,'admin')",
      [email, await bcrypt.hash(password, 12), process.env.ADMIN_NAME || 'Admin']);
  }
  console.log(`Admin account ready: ${email}`);
}

const port = process.env.PORT || 3000;
db.migrate()
  .then(ensureAdmin)
  .then(() => app.listen(port, () => console.log(`VaadApp listening on ${port}`)))
  .catch((e) => { console.error('Startup failed', e); process.exit(1); });

module.exports = app;
