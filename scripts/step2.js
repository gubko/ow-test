// CLI step 2: requirements → routing. Saves out/step2.json.
// Run: npm run step2
import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadWorkbook } from '../src/data/loadWorkbook.js';
import { extractRequirements } from '../src/agents/requirementsAgent.js';
import { routeAll, STATUS } from '../src/agents/routingAgent.js';

process.env.LOG_TO_CONSOLE ??= '0'; // keep this output readable; set to 1 to see every agent event

const file = process.argv[2] || 'data/Air_Freight_RFP_Mock_Data.xlsx';
const { lanes, legs } = await loadWorkbook(file);
const { lanes: withReqs } = await extractRequirements(lanes);
const { lanes: routed, summary } = routeAll(withReqs, legs);

console.log('\n=== ROUTING SUMMARY ===');
console.table({
  'OK – direct flight': summary.okDirect,
  'OK – connecting flights': summary.okConnecting,
  'TRADE-OFF – on time, drops a service': summary.tradeOff,
  'LATE – no route meets deadline': summary.late,
  'UNREACHABLE – no route at all': summary.unreachable,
  'Needs a person': summary.needsHuman,
});

const row = (l) => ({
  lane: l.laneId,
  'O→D': `${l.origin}→${l.destination}`,
  maxDays: l.maxTransitDays,
  route: l.routing.route ? l.routing.route.airports.join('→') : '—',
  days: l.routing.route?.totalDays ?? '—',
  covered: l.routing.route?.covered.join(', ') || '—',
  missing: l.routing.route?.missing.map((m) => m.service).join(', ') || '—',
});

for (const s of Object.values(STATUS)) {
  const group = routed.filter((l) => l.routing.status === s);
  if (!group.length) continue;
  console.log(`\n=== ${s} (${group.length}) – first 5 ===`);
  console.table(group.slice(0, 5).map(row));
  if (s !== STATUS.OK) console.log('Why:', group[0].laneId, '-', group[0].routing.humanReason);
}

mkdirSync('out', { recursive: true });
writeFileSync('out/step2.json', JSON.stringify({ summary, lanes: routed }, null, 2));
console.log('\nFull results saved to out/step2.json');
