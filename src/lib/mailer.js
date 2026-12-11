// Sends email via Resend (HTTP API, works on Render free tier) or SMTP.
// If neither is configured, the message is written to the server log.
let nodemailer;

async function sendMail({ to, subject, text, html }) {
  const from = process.env.MAIL_FROM || 'VaadApp <onboarding@resend.dev>';
  if (process.env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, subject, text, html }),
    });
    if (!r.ok) throw new Error(`Resend error ${r.status}: ${await r.text()}`);
    return;
  }
  if (process.env.SMTP_HOST) {
    nodemailer = nodemailer || require('nodemailer');
    const transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
    await transport.sendMail({ from, to, subject, text, html });
    return;
  }
  console.log(`[mail not configured] To: ${to}\nSubject: ${subject}\n${text}`);
}

module.exports = { sendMail };
