const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL is not set. Add your Neon connection string as an environment variable.');
  process.exit(1);
}

const isLocal = /localhost|127\.0\.0\.1|\/var\/run/.test(connectionString);
// SSL is configured here explicitly, so drop libpq-style params that pg would
// otherwise reinterpret (and warn about).
const url = new URL(connectionString);
['sslmode', 'channel_binding', 'uselibpqcompat'].forEach((p) => url.searchParams.delete(p));
const pool = new Pool({
  connectionString: url.toString(),
  ssl: isLocal ? false : { rejectUnauthorized: true },
  max: 5,
});

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS buildings (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      address TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      gender TEXT NOT NULL DEFAULT 'none' CHECK (gender IN ('male','female','none')),
      role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user')),
      building_id INTEGER REFERENCES buildings(id) ON DELETE SET NULL,
      lang TEXT NOT NULL DEFAULT 'he',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS password_resets (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS uploads (
      id SERIAL PRIMARY KEY,
      building_id INTEGER NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
      period TEXT NOT NULL,
      filename TEXT NOT NULL,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE uploads DROP COLUMN IF EXISTS headers;
    ALTER TABLE uploads DROP COLUMN IF EXISTS rows;
    ALTER TABLE uploads DROP COLUMN IF EXISTS result;
    ALTER TABLE uploads ADD COLUMN IF NOT EXISTS sheet_name TEXT;
    CREATE INDEX IF NOT EXISTS uploads_building_period ON uploads(building_id, period);

    -- Report lines (income / expense / project / transfer = not in the P&L).
    CREATE TABLE IF NOT EXISTS categories (
      id SERIAL PRIMARY KEY,
      building_id INTEGER NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('income','expense','project','transfer')),
      sort INTEGER NOT NULL DEFAULT 0,
      note_ref INTEGER,
      keywords TEXT NOT NULL DEFAULT '',
      aliases TEXT NOT NULL DEFAULT '',
      priority INTEGER NOT NULL DEFAULT 10,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS categories_building ON categories(building_id);

    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY,
      upload_id INTEGER NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
      building_id INTEGER NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
      line_no INTEGER NOT NULL,
      txn_date DATE,
      value_date DATE,
      description TEXT NOT NULL DEFAULT '',
      amount NUMERIC(14,2) NOT NULL,
      balance NUMERIC(14,2),
      reference TEXT,
      category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
      classified_by TEXT
    );
    CREATE INDEX IF NOT EXISTS transactions_upload ON transactions(upload_id);
    CREATE INDEX IF NOT EXISTS transactions_building ON transactions(building_id);

    -- Yearly budget per category (the "proposed" budget is next year's row).
    CREATE TABLE IF NOT EXISTS budgets (
      building_id INTEGER NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      year INTEGER NOT NULL,
      amount NUMERIC(14,2) NOT NULL,
      PRIMARY KEY (category_id, year)
    );

    -- Per-year report extras: balances, investment result, notes.
    CREATE TABLE IF NOT EXISTS year_reports (
      building_id INTEGER NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
      year INTEGER NOT NULL,
      opening JSONB NOT NULL DEFAULT '[]',
      closing JSONB NOT NULL DEFAULT '[]',
      investment_result NUMERIC(14,2),
      notes TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (building_id, year)
    );
  `);
}

module.exports = { pool, migrate, query: (text, params) => pool.query(text, params) };
