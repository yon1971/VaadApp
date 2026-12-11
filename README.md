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

## Excel processing
`src/lib/excel.js` holds the bank-file parser and the monthly-result builder. The current version reads the first sheet generically; the final mapping follows the sample files.
