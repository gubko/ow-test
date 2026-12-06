// CLI step 1: load the workbook, extract requirements, list lanes that need a person.
// Run: npm run step1   (works without API keys: falls back to keyword rules)
import 'dotenv/config';
import { loadWorkbook } from '../src/data/loadWorkbook.js';
import { extractRequirements } from '../src/agents/requirementsAgent.js';
import { providerStatus } from '../src/llm/index.js';

const file = process.argv[2] || 'data/Air_Freight_RFP_Mock_Data.xlsx';

console.log('\nLLM providers:', providerStatus().map((p) => `${p.name}=${p.status}`).join(', '), '\n');
const { lanes, legs } = await loadWorkbook(file);
const { lanes: parsed, summary } = await extractRequirements(lanes);

console.log('\n=== SUMMARY ===');
console.log(summary);

console.log('\n=== SAMPLE (first 8 lanes) ===');
console.table(parsed.slice(0, 8).map((l) => ({
  lane: l.laneId, route: `${l.origin}→${l.destination}`, tons: l.tons, maxDays: l.maxTransitDays,
  requirements: l.requirements.join(', ') || '(none)', source: l.reqSource,
})));

const review = parsed.filter((l) => l.needsReview);
if (review.length) {
  console.log('\n=== NEEDS HUMAN REVIEW ===');
  review.forEach((l) => console.log(`${l.laneId} ${l.origin}→${l.destination}: ${l.reviewReason}`));
}
console.log(`\nTransit table: ${legs.length} legs loaded.`);
