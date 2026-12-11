# VaadApp

Building committee (ועד בית) finances web app.

- **Admin** creates buildings and users, and assigns each user to a building.
- **Users** see only their own building: they upload the monthly bank Excel file, view the processed monthly result, and export it back to Excel.
- Hebrew and English with a language switcher (Hebrew is right-to-left). All UI text lives in `locales/he.json` and `locales/en.json`; gendered Hebrew strings have `male` / `female` / `none` variants.
- Email + password login, sign-up, "forgot password" (email with a link and a 6-digit code), "remember me" (30 days), bcrypt password hashing.

## Stack
Node.js 20+, Express 5, EJS, PostgreSQL (Neon), sessions stored in Postgres, ExcelJS.

## Run locally
```bash
npm install
cp .env.example .env   # fill in DATABASE_URL etc.
node --env-file=.env src/server.js
```
Tables are created automatically on startup.

## Deploy on Render
Web service, runtime Node, build `npm install`, start `npm start`. Environment variables: see `.env.example` (at least `DATABASE_URL`, `SESSION_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `NODE_ENV=production`).

## How the money flow works
1. Each month, upload the bank export (.xlsx). The app finds the bank table (תאריך / תיאור התנועה / זכות/חובה / יתרה), detects the month from the dates, and replaces that month if it was uploaded before.
2. Every row is classified into a report line (category): first by how the same description was classified before in this building, then by keywords. Rows can be corrected from a dropdown.
3. The cumulative report (like the "דוח מצטבר" tab) sums the lines per month next to the year's budget, % used, next year's proposed budget, bank balances and notes.
4. Export gives a workbook with one tab per uploaded month (bank rows + classification block with formulas) and the cumulative tab whose month columns reference those tabs.

A whole workbook can also be uploaded once to load history: month tabs that already have a classification block under the bank rows keep that classification, and a cumulative tab fills in budgets, balances and notes.

Code: `src/lib/bank.js` (parsing), `src/lib/categories.js` (default lines and classification), `src/lib/report.js` (report and Excel export).
