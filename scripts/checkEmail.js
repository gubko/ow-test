// Checks the email connection and sends one test email to DEMO_RECIPIENT.
// Uses Gmail API (OAuth) if set up, otherwise Gmail SMTP (app password).
// Run: npm run check-email
import 'dotenv/config';
import { emailMode, sendEmail, demoRecipient } from '../src/services/mailer.js';
import * as gmail from '../src/services/gmailApi.js';

process.env.LOG_TO_CONSOLE = '0';
const mode = emailMode();
console.log(`Email mode: ${mode}`);
if (mode === 'dry-run') {
  if (!process.env.DEMO_RECIPIENT) console.log('✗ DEMO_RECIPIENT is not set in .env (the one inbox all emails go to).');
  console.log('✗ No email configured. Either:\n  • Gmail API: save the OAuth client JSON to credentials/google-oauth.json, then run "npm run gmail-auth"\n  • SMTP: set GMAIL_USER and GMAIL_APP_PASSWORD in .env');
  process.exit(1);
}
try {
  if (mode === 'gmail-api') console.log(`✓ Gmail API signed in as ${(await gmail.getProfile()).emailAddress}`);
  const r = await sendEmail({ audience: 'RFP Team', subject: 'RFP Agent email check', text: 'If you can read this, sending works.' });
  console.log(`✓ Test email ${r.status} to ${demoRecipient()}`);
} catch (e) {
  console.log(`✗ ${e.message}`);
  process.exit(1);
}
