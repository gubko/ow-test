// Diagnostic: one mailbox check, prints every reply found and how it was classified.
// Run: npm run inbox-check
import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { checkForReplies } from '../src/services/inboxWatcher.js';
import { emailMode } from '../src/services/mailer.js';

process.env.LOG_TO_CONSOLE = '1';
if (!existsSync('out/step4.json')) { console.error('Run "npm run step4" first.'); process.exit(1); }
const { rfpId, quote } = JSON.parse(readFileSync('out/step4.json', 'utf8'));
const since = quote.sentAt;
console.log(`Mode: ${emailMode()} | looking for subject "Proposal for RFP ${rfpId}" since ${since}\n`);
try {
  const replies = await checkForReplies(rfpId, since);
  if (!replies.length) {
    console.log('✗ No replies found.\n  • Did you reply to the "[TO: Customer] Proposal for RFP …" email (not the pricing thread)?\n  • Is GMAIL_USER the mailbox that received it?');
  }
  for (const r of replies) {
    console.log(`${r.kind === 'accept' ? '✓' : '•'} ${r.kind.toUpperCase().padEnd(7)} ${r.date}  from ${r.from}\n  subject: ${r.subject}\n  customer text: "${r.text.slice(0, 200).replace(/\n/g, ' ')}"\n`);
  }
} catch (e) {
  console.log(`✗ Mailbox check failed: ${e.message}`);
  if (/auth|login|credentials/i.test(e.message)) console.log('  → Check GMAIL_USER / GMAIL_APP_PASSWORD in .env');
}
