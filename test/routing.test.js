import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.LOG_TO_CONSOLE = '0';
const { buildGraph, routeLane, routeAll, decideLane, STATUS } = await import('../src/agents/routingAgent.js');
const { loadWorkbook } = await import('../src/data/loadWorkbook.js');
const { extractByRules } = await import('../src/agents/requirementsAgent.js');

const T = 'Temperature controlled (2-8 C)', DG = 'Dangerous goods', FR = 'Fragile handling';
const leg = (o, d, days, services = []) => ({ origin: o, destination: d, transitDays: days, services });
const lane = (o, d, max, requirements = []) => ({ laneId: 'X', origin: o, destination: d, maxTransitDays: max, requirements });

const legs = [
  leg('A', 'B', 5, [DG]),          // direct, no fragile
  leg('A', 'C', 2, [DG, FR]),
  leg('C', 'B', 2, [DG, FR]),      // A→C→B: 4 days, DG+FR
  leg('A', 'D', 1, [T]),
  leg('D', 'B', 1, []),            // A→D→B: 2 days, nothing on 2nd leg
  leg('E', 'F', 1, []),
];
const g = buildGraph(legs);

test('OK: picks fastest route covering all requirements, even with connections', () => {
  const r = routeLane(lane('A', 'B', 10, [DG, FR]), g);
  assert.equal(r.status, STATUS.OK);
  assert.deepEqual(r.route.airports, ['A', 'C', 'B']);
  assert.equal(r.route.totalDays, 4);
});

test('a service counts only if every leg offers it', () => {
  const r = routeLane(lane('A', 'B', 2, [T]), g);
  assert.equal(r.status, STATUS.TRADE_OFF); // A→D→B is on time but D→B lacks temp control
  assert.deepEqual(r.route.missing[0], { service: T, missingOn: ['D→B'] });
});

test('TRADE_OFF: on-time route with fewest drops; slower all-services route offered as alternative', () => {
  const r = routeLane(lane('A', 'B', 3, [DG, FR]), g);
  assert.equal(r.status, STATUS.TRADE_OFF);
  assert.deepEqual(r.route.airports, ['A', 'D', 'B']);
  assert.deepEqual(r.alternatives[0].airports, ['A', 'C', 'B']);
  assert.ok(r.needsHuman);
});

test('LATE: nothing meets the deadline', () => {
  const r = routeLane(lane('A', 'B', 1, [DG]), g);
  assert.equal(r.status, STATUS.LATE);
  assert.equal(r.needsHuman, true);
});

test('UNREACHABLE: disconnected airports', () => {
  assert.equal(routeLane(lane('A', 'F', 30), g).status, STATUS.UNREACHABLE);
});

test('human can switch to the alternative', () => {
  const routed = { ...lane('A', 'B', 3, [DG, FR]), routing: routeLane(lane('A', 'B', 3, [DG, FR]), g) };
  const d = decideLane(routed, { action: 'alternative', index: 0 });
  assert.deepEqual(d.routing.route.airports, ['A', 'C', 'B']);
  assert.equal(d.routing.needsHuman, false);
});

test('mock workbook: every lane classified, ANC/FAI island unreachable, routes valid', async () => {
  const { lanes, legs: realLegs } = await loadWorkbook('data/Air_Freight_RFP_Mock_Data.xlsx');
  const withReqs = lanes.map((l) => ({ ...l, requirements: extractByRules(l.email) }));
  const { lanes: out, summary } = routeAll(withReqs, realLegs);
  assert.equal(summary.okDirect + summary.okConnecting + summary.tradeOff + summary.late + summary.unreachable, 100);
  assert.equal(summary.unreachable, 5);
  const legSet = new Set(realLegs.map((l) => `${l.origin}-${l.destination}`));
  for (const l of out) {
    const r = l.routing.route;
    if (!r) continue;
    assert.equal(r.airports[0], l.origin); assert.equal(r.airports.at(-1), l.destination);
    for (const x of r.legs) assert.ok(legSet.has(`${x.from}-${x.to}`), `${l.laneId} uses non-existent leg`);
    if (l.routing.status === STATUS.OK) { assert.ok(r.totalDays <= l.maxTransitDays); assert.equal(r.missing.length, 0); }
  }
});
