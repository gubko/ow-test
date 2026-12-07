import { test, after } from 'node:test';
import assert from 'node:assert/strict';
process.env.LOG_TO_CONSOLE = '0';
process.env.LLM_BASE_DELAY_MS = '1';
delete process.env.GMAIL_USER; delete process.env.GMAIL_APP_PASSWORD;
const { _setProviders, _resetProviders } = await import('../src/llm/index.js');
const Q = await import('../src/agents/quoteAgent.js');

after(() => _resetProviders());

const route = (airports, days, covered = [], missing = []) => ({ airports, legs: airports.slice(1).map((a, i) => ({ from: airports[i], to: a, days: 1 })), totalDays: days, covered, missing: missing.map((s) => ({ service: s, missingOn: [] })) });
const lanes = [
  { laneId: 'L001', origin: 'AAA', destination: 'BBB', tons: 10, maxTransitDays: 5, email: 'hi. Thanks, Maya', routing: { status: 'OK', route: route(['AAA', 'BBB'], 3, ['Dangerous goods']) } },
  { laneId: 'L002', origin: 'CCC', destination: 'DDD', tons: 20, maxTransitDays: 5, email: 'Regards, Maya', routing: { status: 'TRADE_OFF', route: route(['CCC', 'XXX', 'DDD'], 4, [], ['Fragile handling']) } },
  { laneId: 'L003', origin: 'EEE', destination: 'FFF', tons: 5, maxTransitDays: 2, email: 'Maya', routing: { status: 'LATE', route: route(['EEE', 'FFF'], 6) } },
  { laneId: 'L004', origin: 'FAI', destination: 'SIN', tons: 7, maxTransitDays: 20, email: 'x', routing: { status: 'UNREACHABLE', route: null } },
];
const prices = [{ laneId: 'L001', pricePerTon: 1500 }, { laneId: 'L002', pricePerTon: 1200.5 }, { laneId: 'L003', pricePerTon: 900 }];
const down = () => _setProviders([{ name: 'Claude', available: () => true, async call() { throw Object.assign(new Error('x'), { status: 503 }); } }]);

test('quote lists every lane: route, services provided / not provided, price; unreachable listed separately', async () => {
  down();
  const d = await Q.composeQuote({ rfpId: 'R1', lanes, prices });
  assert.equal(d.contact, 'Maya');
  assert.deepEqual(d.issues, []);
  assert.equal(d.stats.served, 3); assert.equal(d.stats.notServed, 1);
  assert.equal(d.stats.allServices + d.stats.partialServices + d.stats.overDeadline, d.stats.served);
  assert.equal(d.stats.totalValue, 1500 * 10 + 1200.5 * 20 + 900 * 5);
  assert.match(d.text, /L001 {2}AAA→BBB[\s\S]*Route: AAA → BBB[\s\S]*Special services provided: Dangerous goods[\s\S]*\$1,500 per ton/);
  assert.match(d.text, /NOT available on this route: Fragile handling/);
  assert.match(d.text, /exceeds your 2-day maximum/);
  assert.match(d.text, /LANES WE CANNOT SERVE[\s\S]*L004 {2}FAI→SIN/);
  assert.match(d.text, /reply to this email with the word ACCEPT/);
  assert.equal(d.coverSource, 'template');
});

test('AI writes only the cover note; prices come from data', async () => {
  _setProviders([{ name: 'Claude', available: () => true, async call() { return 'Hi Maya, great news, everything is $1 per ton!'; } }]);
  const d = await Q.composeQuote({ rfpId: 'R1', lanes, prices });
  assert.equal(d.coverSource, 'Claude');
  assert.match(d.text, /\$1,500 per ton/); // table still uses real data
});

test('missing price blocks sending', async () => {
  down();
  const d = await Q.composeQuote({ rfpId: 'R1', lanes, prices: prices.slice(1) });
  assert.match(d.issues.join(), /L001: missing or invalid price/);
  await assert.rejects(Q.sendQuote(d), /not sendable/);
});

test('human edit is what gets sent', async () => {
  down();
  const d = await Q.composeQuote({ rfpId: 'R1', lanes, prices });
  const s = await Q.sendQuote(d, { editedText: d.text + '\nP.S. edited' });
  assert.equal(s.edited, true);
  assert.match(s.sent.text, /P\.S\. edited/);
  assert.match(s.sent.subject, /^\[TO: Customer\] Proposal for RFP R1/);
});
