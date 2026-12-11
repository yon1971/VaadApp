const db = require('../db');

// Default report lines, taken from the building's cumulative report layout.
// keywords: matched against the bank description (comma separated).
// aliases: other names the same line has in the monthly tabs (used on import).
// priority: lower is tried first; the generic dues line is the fallback.
const DEFAULTS = [
  { kind: 'income', name: 'הכנסות מדמי ועד', note_ref: 2, priority: 1000, keywords: 'העברה מ,הו"ק מ,הפקדת,זיכוי ממס"ב,שיק,החז שיק', aliases: 'דמי ועד' },
  { kind: 'income', name: 'השכרת חניות', keywords: 'חניה', aliases: '' },
  { kind: 'income', name: 'מעלית שבת', keywords: 'טרנזילה,בלינק', aliases: '' },
  { kind: 'income', name: 'הכנסות מרכבים חשמליים', note_ref: 3, keywords: '', aliases: 'חשמל רכבים' },
  { kind: 'income', name: 'חדר אירועים', keywords: '', aliases: 'השכרת חדר דיירים' },
  { kind: 'income', name: 'הכנסות מפקדון שוטף', keywords: 'קבלת תשלום על יתרת זכות,תשלום מס במקור', aliases: 'הכנסות מריבית,הכנסות ריבית' },
  { kind: 'income', name: 'החזר ביטוח הפניקס', note_ref: 4, keywords: 'החזר ביטוח', aliases: 'הכנסות אחרות - חברת ביטוח פיניקס' },
  { kind: 'expense', name: 'דמי ניהול קבועים', keywords: 'רא אור', aliases: '' },
  { kind: 'expense', name: 'הוצאות אחזקה משתנות', keywords: '', aliases: 'דמי ניהול משתנים' },
  { kind: 'expense', name: 'חשמל', keywords: 'חברת החשמל', aliases: '' },
  { kind: 'expense', name: 'אלקטרה', keywords: 'אלקטרה', aliases: '' },
  { kind: 'expense', name: 'כיבוי אש', keywords: '', aliases: 'פסטפיבר - ביקורת וציוד אש' },
  { kind: 'expense', name: 'אפיק בקרת מעליות', keywords: 'אפיק', aliases: '' },
  { kind: 'expense', name: 'ניקוי פיר מעליות', keywords: '', aliases: 'אלכסרים - ניקוי פיר מעליות' },
  { kind: 'expense', name: 'אינסטלציה וגינון', keywords: '', aliases: 'אינסטלטור' },
  { kind: 'expense', name: 'בזק', keywords: 'בזק', aliases: '' },
  { kind: 'expense', name: 'פרטנר', keywords: 'פרטנר', aliases: '' },
  { kind: 'expense', name: 'דמי ניהול חשבון', keywords: 'עמלת', aliases: '' },
  { kind: 'expense', name: 'ביטוח', keywords: 'הפניקס ביט', aliases: 'הפניקס ביטוח' },
  { kind: 'expense', name: 'בלת"מ', keywords: '', aliases: '' },
  { kind: 'expense', name: 'מס פקדונות', keywords: '', aliases: 'מס פקדון' },
  { kind: 'project', name: 'חדר אשפה', keywords: '', aliases: 'שיפוץ חדר אשפה' },
  { kind: 'project', name: 'תיקון משאבת אש', keywords: 'פלסטפיבר,אומגה משאבות', aliases: 'פסטפיבר - משאבות אש,אומגה משאבות' },
  { kind: 'project', name: 'איטום קיר חיצוני', keywords: '', aliases: '' },
  { kind: 'project', name: 'רכבים חשמליים', keywords: '', aliases: '' },
  { kind: 'project', name: 'אינטרקום ודלתות', keywords: '', aliases: 'גביה מיוחדת - דלתות לובי מקדמה,דלתות לובי פלטה לאינטרקום' },
  { kind: 'transfer', name: 'הפקדות ופירעונות פיקדונות (לא בדוח)', priority: 50, keywords: 'פיקדון,פקדון', aliases: '' },
  // Deposit profit and its tax go to the investment result, not to current income.
  { kind: 'transfer', name: 'רווח מפיקדונות (פעילות השקעה)', priority: 5, keywords: 'רווח מפיקדון,חיוב מס בפרעון', aliases: '' },
];

const KIND_ORDER = { income: 0, expense: 1, project: 2, transfer: 3 };

const norm = (s) => String(s || '').replace(/["'״׳`]/g, '').replace(/\s+/g, ' ').trim();
const splitList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

async function ensureDefaults(buildingId) {
  const { rowCount } = await db.query('SELECT 1 FROM categories WHERE building_id = $1 LIMIT 1', [buildingId]);
  if (rowCount) return;
  let sort = 0;
  for (const c of DEFAULTS) {
    sort += 10;
    await db.query(
      `INSERT INTO categories (building_id, name, kind, sort, note_ref, keywords, aliases, priority)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [buildingId, c.name, c.kind, sort, c.note_ref || null, c.keywords, c.aliases, c.priority || 10]);
  }
}

async function listCategories(buildingId) {
  await ensureDefaults(buildingId);
  const { rows } = await db.query('SELECT * FROM categories WHERE building_id = $1', [buildingId]);
  return rows.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.sort - b.sort || a.id - b.id);
}

// Finds the category for a label from a monthly tab (by name or alias); creates it if new.
async function categoryForLabel(buildingId, cats, label, section) {
  const n = norm(label);
  let cat = cats.find((c) => norm(c.name) === n || splitList(c.aliases).some((a) => norm(a) === n));
  if (cat) return cat;
  const kind = ['income', 'project'].includes(section) ? section : 'expense';
  const sort = Math.max(0, ...cats.filter((c) => c.kind === kind).map((c) => c.sort)) + 10;
  const { rows } = await db.query(
    'INSERT INTO categories (building_id, name, kind, sort) VALUES ($1,$2,$3,$4) RETURNING *',
    [buildingId, label.trim(), kind, sort]);
  cats.push(rows[0]);
  return rows[0];
}

/**
 * Returns a classifier for one building. Order:
 * 1. a row with the same description (and preferably the same amount) that was
 *    classified before in this building;
 * 2. keyword rules, by priority.
 */
async function buildClassifier(buildingId, cats) {
  const { rows: hist } = await db.query(
    `SELECT description, amount, category_id FROM transactions
      WHERE building_id = $1 AND category_id IS NOT NULL ORDER BY txn_date DESC NULLS LAST, id DESC`,
    [buildingId]);
  const byDesc = new Map();
  const byDescAmount = new Map();
  for (const h of hist) {
    const d = norm(h.description);
    if (!byDesc.has(d)) byDesc.set(d, h.category_id);
    const k = `${d}|${Number(h.amount)}`;
    if (!byDescAmount.has(k)) byDescAmount.set(k, h.category_id);
  }
  const valid = new Set(cats.map((c) => c.id));
  const rules = cats
    .filter((c) => splitList(c.keywords).length)
    .sort((a, b) => a.priority - b.priority || a.sort - b.sort)
    .map((c) => ({ id: c.id, fallback: c.priority >= 1000, keywords: splitList(c.keywords).map(norm) }));

  return function classify(txn) {
    const d = norm(txn.description);
    const exact = byDescAmount.get(`${d}|${Number(txn.amount)}`);
    if (exact && valid.has(exact)) return { categoryId: exact, by: 'history' };
    const same = byDesc.get(d);
    if (same && valid.has(same)) return { categoryId: same, by: 'history' };
    for (const r of rules) {
      // The generic fallback (dues) only takes money coming in, except returned cheques.
      if (r.fallback && txn.amount < 0 && !d.startsWith('החז')) continue;
      if (r.keywords.some((k) => d.includes(k))) return { categoryId: r.id, by: 'rule' };
    }
    return { categoryId: null, by: null };
  };
}

module.exports = { DEFAULTS, KIND_ORDER, ensureDefaults, listCategories, categoryForLabel, buildClassifier, norm, splitList };
