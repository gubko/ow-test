import { test, after } from 'node:test';
import assert from 'node:assert/strict';
process.env.LOG_TO_CONSOLE = '0';
process.env.LLM_BASE_DELAY_MS = '1';
const { _setProviders, _resetProviders } = await import('../src/llm/index.js');
const { extractRequirements, extractByRules } = await import('../src/agents/requirementsAgent.js');
const { loadWorkbook } = await import('../src/data/loadWorkbook.js');

after(() => _resetProviders());

test('rules extract each service type and "none"', () => {
  assert.deepEqual(extractByRules('standard general cargo is fine; no special services needed'), []);
  assert.deepEqual(extractByRules('please keep the goods between 2 and 8 degrees C'), ['Temperature controlled (2-8 C)']);
  assert.deepEqual(extractByRules('approved dangerous-goods handling; oversized-cargo capability'), ['Dangerous goods', 'Oversized cargo']);
  assert.deepEqual(extractByRules('high-value items, so we need secure handling; fragile'), ['High-value security', 'Fragile handling']);
});

test('rules agree with the intended requirements on the full mock workbook (no unexplained misses)', async () => {
  const { lanes } = await loadWorkbook('data/Air_Freight_RFP_Mock_Data.xlsx');
  assert.equal(lanes.length, 100);
  // every non-"standard" email should yield at least one service
  for (const l of lanes) {
    const none = /standard general cargo|nothing special|no (special|additional) services/i.test(l.email);
    assert.equal(extractByRules(l.email).length === 0, none, `${l.laneId}: ${l.email}`);
  }
});

test('AI/rules disagreement is flagged for human review; AI down falls back to rules', async () => {
  const lanes = [
    { laneId: 'L001', origin: 'A', destination: 'B', email: 'fragile goods please' },
    { laneId: 'L002', origin: 'C', destination: 'D', email: 'oversized pieces' },
  ];
  _setProviders([{ name: 'Claude', available: () => true, async call() {
    return JSON.stringify({ lanes: [
      { laneId: 'L001', services: ['Fragile handling'] },
      { laneId: 'L002', services: ['Oversized cargo', 'High-value security'] },
    ] });
  } }]);
  const { lanes: out, summary } = await extractRequirements(lanes);
  assert.equal(out[0].needsReview, false);
  assert.equal(out[1].needsReview, true);
  assert.equal(summary.needsReview, 1);

  _setProviders([{ name: 'Claude', available: () => true, async call() { throw Object.assign(new Error('down'), { status: 503 }); } }]);
  const r2 = await extractRequirements(lanes);
  assert.equal(r2.summary.aiUnavailable, true);
  assert.deepEqual(r2.lanes[1].requirements, ['Oversized cargo']);
  assert.equal(r2.lanes[1].reqSource, 'rules');
});
