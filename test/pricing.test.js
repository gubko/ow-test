import { test, after } from 'node:test';
import assert from 'node:assert/strict';
process.env.LOG_TO_CONSOLE = '0';
process.env.LLM_BASE_DELAY_MS = '1';
delete process.env.GMAIL_USER; delete process.env.GMAIL_APP_PASSWORD; // never send from tests
const { _setProviders, _resetProviders } = await import('../src/llm/index.js');
const P = await import('../src/agents/pricingAgent.js');
const { getOutbox, demoRecipient } = await import('../src/services/mailer.js');

after(() => _resetProviders());

const mkLane = (id, o, d, tons, days, covered = []) => ({
  laneId: id, origin: o, destination: d, tons, maxTransitDays: 20,
  routing: { route: { airports: [o, d], legs: [{ from: o, to: d, days }], totalDays: days, covered, missing: [] } },
});
const lanes = [mkLane('L001', 'AAA', 'BBB', 10, 5), mkLane('L002', 'CCC', 'DDD', 80, 7, ['Dangerous goods']),
  mkLane('L003', 'EEE', 'FFF', 60, 3), mkLane('L004', 'GGG', 'HHH', 5, 9, ['Fragile handling']),
  { laneId: 'L005', origin: 'X', destination: 'Y', tons: 1, routing: { route: null } }];

test('parser handles varied formats and shared prices', () => {
  const t = `L001 (AAA-BBB): $1,240/t\nFor L002 we recommend USD 1,875.50 per ton.\nL003 and L004 both at 1,300 USD per tonne.\nL005: holding.\nL006 LHR-YYZ: 1,550/t\nL007 MEX-BOG: 1925 per ton, 8 days`;
  assert.deepEqual(P.parsePricesByRules(t, ['L001', 'L002', 'L003', 'L004', 'L005', 'L006', 'L007']), { L001: 1240, L002: 1875.5, L003: 1300, L004: 1300, L006: 1550, L007: 1925 });
});

test('draft excludes lanes without a route', () => {
  const d = P.draftPricingRequest('RFP-T', lanes);
  assert.deepEqual(d.laneIds, ['L001', 'L002', 'L003', 'L004']);
  assert.match(d.text, /L002 \| CCC→DDD/);
});

test('AI down: template reply → parser recovers every price; 2 heaviest lanes held and flagged; email locked to demo address', async () => {
  _setProviders([{ name: 'Claude', available: () => true, async call() { throw Object.assign(new Error('down'), { status: 503 }); } }]);
  const req = await P.sendPricingRequest(P.draftPricingRequest('RFP-T', lanes));
  const reply = await P.mockPricingTeamReply(req, lanes);
  assert.equal(reply.source, 'template');
  assert.deepEqual(reply.held.sort(), ['L002', 'L003']);
  const { prices, summary } = await P.extractPrices(reply.text, lanes, req.laneIds);
  assert.equal(summary.needsReview, 2);
  assert.equal(prices.find((p) => p.laneId === 'L001').pricePerTon, P.referencePrice(lanes[0]));
  assert.ok(getOutbox().every((m) => m.to === demoRecipient()));
  assert.throws(() => P.approvePrices(prices), /no price for L002, L003/);
  const ok = P.approvePrices(prices, { L002: 2000, L003: 1500 });
  assert.equal(ok.find((p) => p.laneId === 'L002').source, 'human');
});

test('AI and parser disagree → flagged', async () => {
  _setProviders([{ name: 'Claude', available: () => true, async call() {
    return JSON.stringify({ prices: [{ laneId: 'L001', pricePerTon: 9999 }, { laneId: 'L004', pricePerTon: P.referencePrice(lanes[3]) }] });
  } }]);
  const text = `L001: $${P.referencePrice(lanes[0])}/t\nL004: $${P.referencePrice(lanes[3])}/t`;
  const { prices } = await P.extractPrices(text, lanes, ['L001', 'L004']);
  const l1 = prices.find((p) => p.laneId === 'L001');
  assert.equal(l1.needsReview, true);
  assert.match(l1.issues.join(), /parser read/);
  assert.equal(prices.find((p) => p.laneId === 'L004').needsReview, false);
});
