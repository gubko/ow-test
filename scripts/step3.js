// CLI step 3: requirements → routing → pricing email loop. Saves out/step3.json.
// Human steps are simulated here (marked "simulated"); in the web UI they are real clicks.
// Run: npm run step3
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadWorkbook } from '../src/data/loadWorkbook.js';
import { extractRequirements } from '../src/agents/requirementsAgent.js';
import { routeAll, decideLane, STATUS } from '../src/agents/routingAgent.js';
import { draftPricingRequest, sendPricingRequest, mockPricingTeamReply, extractPrices, approvePrices, referencePrice } from '../src/agents/pricingAgent.js';
import { isLive, demoRecipient, emailMode } from '../src/services/mailer.js';

process.env.LOG_TO_CONSOLE ??= '1';
const rfpId = `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-001`; // shown as "RFP 20261207-001"
const file = process.argv[2] || 'data/Air_Freight_RFP_Mock_Data.xlsx';

console.log(`\nEmail mode: ${isLive() ? `LIVE (${emailMode()}) → ${demoRecipient()}` : 'DRY-RUN (no Gmail credentials) → out/outbox/'}\n`);

const { lanes, legs } = await loadWorkbook(file);
const { lanes: withReqs } = await extractRequirements(lanes);
let { lanes: routed } = routeAll(withReqs, legs);

// [HUMAN, simulated] routing decisions: accept suggested route for trade-off/late, decline unreachable
routed = routed.map((l) => !l.routing.needsHuman ? l
  : decideLane(l, l.routing.status === STATUS.UNREACHABLE ? { action: 'decline' } : { action: 'accept' }, 'RFP team (simulated)'));

const draft = draftPricingRequest(rfpId, routed);
const request = await sendPricingRequest(draft, 'RFP team (simulated)');            // [HUMAN, simulated]
const reply = await mockPricingTeamReply(request, routed);
const { prices, summary } = await extractPrices(reply.text, routed, request.laneIds);

console.log('\n=== PRICING REPLY (first 12 lines) ===\n' + reply.text.split('\n').slice(0, 12).join('\n') + '\n…');
console.log('\n=== EXTRACTION SUMMARY ===', summary);
const flagged = prices.filter((p) => p.needsReview);
if (flagged.length) {
  console.log('\n=== NEEDS RFP TEAM ===');
  flagged.forEach((p) => console.log(`${p.laneId}: ${p.pricePerTon ?? '—'}  ${p.issues.join('; ')}`));
}

// [HUMAN, simulated] fill held prices with the reference price, approve the rest
const byId = new Map(routed.map((l) => [l.laneId, l]));
const overrides = Object.fromEntries(flagged.filter((p) => p.pricePerTon == null).map((p) => [p.laneId, referencePrice(byId.get(p.laneId))]));
const approved = approvePrices(prices, overrides, 'RFP team (simulated)');

console.log('\n=== APPROVED PRICES (first 8) ===');
console.table(approved.slice(0, 8).map((p) => ({ lane: p.laneId, 'O→D': `${byId.get(p.laneId).origin}→${byId.get(p.laneId).destination}`, '$/ton': p.pricePerTon, source: p.source })));

mkdirSync('out', { recursive: true });
writeFileSync('out/step3.json', JSON.stringify({ rfpId, lanes: routed, request, reply, prices: approved }, null, 2));
console.log('\nSaved out/step3.json');
