// CLI step 5: wait for the customer's ACCEPT → kickoff invite → SQLite log.
//   npm run step5             watch the mailbox (every 30 s, up to 15 min)
//   npm run step5 -- --manual skip the mailbox: "Customer accepted" button (backup path)
import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { watchForAcceptance } from '../src/services/inboxWatcher.js';
import { handleAcceptance } from '../src/agents/kickoffAgent.js';
import { saveProposal } from '../src/services/db.js';
import { emailMode } from '../src/services/mailer.js';

if (!existsSync('out/step4.json')) { console.error('Run "npm run step4" first.'); process.exit(1); }
const state = JSON.parse(readFileSync('out/step4.json', 'utf8'));
const { rfpId, quote } = state;
const manual = process.argv.includes('--manual');

saveProposal({ rfpId, lanes: state.lanes, quote, status: 'sent' });
console.log(`\nProposal ${rfpId} sent at ${quote.sentAt}. Email mode: ${emailMode()}`);

let acceptance;
if (manual) {
  acceptance = { via: 'manual', reviewer: 'RFP team (button)' };
} else {
  console.log(`Waiting for a reply containing ACCEPT to "Proposal for RFP ${rfpId}"…`);
  console.log('In Gmail: open the proposal email → Reply → type ACCEPT → Send.  (Ctrl+C to stop)\n');
  const w = watchForAcceptance({ rfpId, since: quote.sentAt, intervalMs: Number(process.env.INBOX_POLL_MS ?? 30000) });
  const r = await w.done;
  if (!r) { console.log('\nNo ACCEPT received. Run "npm run step5 -- --manual" to use the button path.'); process.exit(0); }
  acceptance = { via: 'email', key: r.key, note: `${r.from}: ${r.text.slice(0, 500)}` };
}

const res = await handleAcceptance(state, acceptance);
if (res.duplicate) { console.log('\nAlready accepted earlier: nothing new sent.'); process.exit(0); }
console.log(`\n✓ Kickoff: ${res.kickoff.when} (invite ${res.invite.status})`);
console.log('✓ Database row:', { rfp_id: res.proposal.rfp_id, status: res.proposal.status, accepted_via: res.proposal.accepted_via, lanes_served: res.proposal.lanes_served, total_value_usd: res.proposal.total_value_usd, kickoff_start: res.proposal.kickoff_start });
console.log('\nInspect everything: npm run db');
