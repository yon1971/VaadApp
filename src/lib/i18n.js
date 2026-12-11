const fs = require('fs');
const path = require('path');

const SUPPORTED = ['he', 'en'];
const DEFAULT_LANG = 'he';
const RTL = new Set(['he']);

const dicts = {};
for (const lang of SUPPORTED) {
  dicts[lang] = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'locales', `${lang}.json`), 'utf8'));
}

function lookup(dict, key) {
  return key.split('.').reduce((o, k) => (o && o[k] !== undefined ? o[k] : undefined), dict);
}

// A translation value may be a plain string, or an object with gendered
// variants: { "male": "...", "female": "...", "none": "..." }.
function translate(lang, gender, key, params = {}) {
  let value = lookup(dicts[lang], key);
  if (value === undefined) value = lookup(dicts[DEFAULT_LANG], key);
  if (value === undefined) value = lookup(dicts.en, key);
  if (value === undefined) return key;
  if (typeof value === 'object') {
    value = value[gender] || value.none || Object.values(value)[0];
  }
  return String(value).replace(/\{(\w+)\}/g, (m, p) => (params[p] !== undefined ? params[p] : m));
}

function middleware(req, res, next) {
  let lang = req.query.lang;
  if (lang && SUPPORTED.includes(lang)) {
    res.cookie('lang', lang, { maxAge: 365 * 24 * 3600 * 1000, sameSite: 'lax' });
  } else {
    lang = req.cookies.lang;
  }
  if (!SUPPORTED.includes(lang)) lang = DEFAULT_LANG;
  req.lang = lang;
  res.locals.lang = lang;
  res.locals.dir = RTL.has(lang) ? 'rtl' : 'ltr';
  res.locals.languages = SUPPORTED;
  // Gender comes from the logged-in user (set later by auth middleware).
  res.locals.t = (key, params) => translate(lang, (req.user && req.user.gender) || 'none', key, params);
  req.t = res.locals.t;
  next();
}

module.exports = { middleware, translate, SUPPORTED };
