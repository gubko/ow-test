// CLI step 4: build the customer proposal from out/step3.json and send it.
// Run: npm run step3 (once), then npm run step4
import 'dotenv/config';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { composeQuote, sendQuote } from '../src/agents/quoteAgent.js';
import { isLive, demoRecipient, emailMode } from '../src/services/mailer.js';

if (!existsSync('out/step3.json')) { console.error('Run "npm run step3" first.'); process.exit(1); }
const { rfpId, lanes, prices } = JSON.parse(readFileSync('out/step3.json', 'utf8'));

console.log(`\nEmail mode: ${isLive() ? `LIVE (${emailMode()}) → ${demoRecipient()}` : 'DRY-RUN → out/outbox/'}\n`);
const draft = await composeQuote({ rfpId, lanes, prices });

console.log('\n=== PROPOSAL PREVIEW (first 30 lines) ===\n');
console.log(draft.text.split('\n').slice(0, 30).join('\n'), '\n…');
console.log('\n=== STATS ===', draft.stats, '\ncover note by:', draft.coverSource);
if (draft.issues.length) { console.log('\nBLOCKED:', draft.issues); process.exit(1); }

const sent = await sendQuote(draft, { reviewer: 'RFP team (simulated)' }); // [HUMAN, simulated]
writeFileSync('out/step4.json', JSON.stringify({ rfpId, lanes, prices, quote: sent }, null, 2));
console.log(`\nProposal ${sent.sent.status}. Saved out/step4.json`);
