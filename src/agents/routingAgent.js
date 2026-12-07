// RoutingAgent: finds how each lane will fly through the client's network.
//
// Deterministic (no LLM): routes must be exact and auditable.
// A special service counts as "fulfilled" only if EVERY leg on the route offers it
// (shippers ask for it "on every leg / throughout / including connections").
//
// Choice rule (agreed with the RFP team):
//   1. Route meeting all requirements within max transit → fastest such route.       status OK
//   2. Otherwise, among routes within max transit → fewest dropped services, then fastest.
//      The fastest all-requirements route (if any, but late) is offered as an alternative. status TRADE_OFF
//   3. No route fits the deadline → best coverage, then fastest; flagged.            status LATE
//   4. No route at all.                                                                status UNREACHABLE
// Statuses 2–4 need a person on the RFP Response Team to decide.
import { log } from '../events.js';

const AGENT = 'RoutingAgent';
const MAX_LEGS = Number(process.env.ROUTE_MAX_LEGS ?? 4);
const MAX_DAYS_CAP = Number(process.env.ROUTE_MAX_DAYS_CAP ?? 60);

export const STATUS = {
  OK: 'OK',
  TRADE_OFF: 'TRADE_OFF',
  LATE: 'LATE',
  UNREACHABLE: 'UNREACHABLE',
};

export function buildGraph(legs) {
  const g = new Map();
  for (const l of legs) {
    if (!g.has(l.origin)) g.set(l.origin, []);
    g.get(l.origin).push(l);
  }
  return g;
}

/** All simple paths origin→destination with ≤ MAX_LEGS legs and ≤ MAX_DAYS_CAP days. */
function enumeratePaths(graph, origin, destination, maxLegs = MAX_LEGS, maxDays = MAX_DAYS_CAP) {
  const out = [];
  const visited = new Set([origin]);
  const stack = [];
  (function dfs(node, days) {
    if (node === destination && stack.length) { out.push([...stack]); return; }
    if (stack.length >= maxLegs) return;
    for (const leg of graph.get(node) ?? []) {
      if (visited.has(leg.destination)) continue;
      const d = days + leg.transitDays;
      if (d > maxDays) continue;
      visited.add(leg.destination); stack.push(leg);
      dfs(leg.destination, d);
      stack.pop(); visited.delete(leg.destination);
    }
  })(origin, 0);
  return out;
}

/** Describe a path against the lane's requirements. */
function describePath(legs, requirements) {
  const totalDays = legs.reduce((s, l) => s + l.transitDays, 0);
  const covered = [], missing = [];
  for (const req of requirements) {
    const lacking = legs.filter((l) => !l.services.includes(req)).map((l) => `${l.origin}→${l.destination}`);
    if (lacking.length) missing.push({ service: req, missingOn: lacking });
    else covered.push(req);
  }
  return {
    airports: [legs[0].origin, ...legs.map((l) => l.destination)],
    legs: legs.map((l) => ({ from: l.origin, to: l.destination, days: l.transitDays, services: l.services })),
    totalDays,
    covered,
    missing,
  };
}

const byFastest = (a, b) => a.totalDays - b.totalDays || a.legs.length - b.legs.length;
const byCoverageThenFastest = (a, b) => a.missing.length - b.missing.length || byFastest(a, b);
const fmt = (r) => `${r.airports.join('→')} (${r.totalDays}d)`;

export function routeLane(lane, graph) {
  const reqs = lane.requirements ?? [];
  const all = enumeratePaths(graph, lane.origin, lane.destination).map((p) => describePath(p, reqs));
  const base = { laneId: lane.laneId, pathsConsidered: all.length };

  if (!all.length) {
    return { ...base, status: STATUS.UNREACHABLE, route: null, alternatives: [], needsHuman: true,
      humanReason: `No flights connect ${lane.origin} to ${lane.destination} in our network (within ${MAX_LEGS} legs).`,
      suggestedActions: ['Decline this lane', 'Source an interline/partner carrier'] };
  }

  const fullReq = all.filter((r) => r.missing.length === 0).sort(byFastest);
  const onTime = all.filter((r) => r.totalDays <= lane.maxTransitDays);
  const fullOnTime = fullReq.filter((r) => r.totalDays <= lane.maxTransitDays);

  if (fullOnTime.length) {
    return { ...base, status: STATUS.OK, route: fullOnTime[0], alternatives: fullOnTime.slice(1, 3), needsHuman: false,
      humanReason: '', suggestedActions: [] };
  }

  if (onTime.length) {
    const best = [...onTime].sort(byCoverageThenFastest)[0];
    const alts = [];
    if (fullReq[0]) alts.push({ ...fullReq[0], note: `All services, but ${fullReq[0].totalDays - lane.maxTransitDays} day(s) over the ${lane.maxTransitDays}-day limit` });
    return { ...base, status: STATUS.TRADE_OFF, route: best, alternatives: alts, needsHuman: true,
      humanReason: `Meets the ${lane.maxTransitDays}-day limit but cannot provide: ${best.missing.map((m) => m.service).join(', ')}.`
        + (fullReq[0] ? ` A route with all services exists: ${fmt(fullReq[0])}.` : ' No route offers all services.'),
      suggestedActions: ['Accept route without those services', fullReq[0] ? 'Offer the slower all-services route' : null, 'Ask shipper to relax requirement or deadline'].filter(Boolean) };
  }

  const best = [...all].sort(byCoverageThenFastest)[0];
  const fastest = [...all].sort(byFastest)[0];
  const alts = fastest !== best ? [{ ...fastest, note: 'Fastest possible route' }] : [];
  return { ...base, status: STATUS.LATE, route: best, alternatives: alts, needsHuman: true,
    humanReason: `No route meets the ${lane.maxTransitDays}-day limit; best option takes ${best.totalDays} days`
      + (best.missing.length ? ` and cannot provide: ${best.missing.map((m) => m.service).join(', ')}.` : '.'),
    suggestedActions: ['Quote with longer transit time', 'Ask shipper to extend deadline', 'Decline this lane'] };
}

export function routeAll(lanes, legs) {
  log(AGENT, 'start', `Routing ${lanes.length} lanes over ${legs.length} flight legs (max ${MAX_LEGS} legs per route)`);
  const graph = buildGraph(legs);
  const results = lanes.map((lane) => {
    const r = routeLane(lane, graph);
    const where = `${lane.laneId} ${lane.origin}→${lane.destination}`;
    if (r.status === STATUS.OK) log(AGENT, 'routed', `${where}: ${fmt(r.route)}`, 'info');
    else log(AGENT, r.status.toLowerCase(), `${where}: ${r.humanReason}`, 'human');
    return { ...lane, routing: r };
  });

  const count = (fn) => results.filter(fn).length;
  const summary = {
    total: results.length,
    okDirect: count((l) => l.routing.status === STATUS.OK && l.routing.route.legs.length === 1),
    okConnecting: count((l) => l.routing.status === STATUS.OK && l.routing.route.legs.length > 1),
    tradeOff: count((l) => l.routing.status === STATUS.TRADE_OFF),
    late: count((l) => l.routing.status === STATUS.LATE),
    unreachable: count((l) => l.routing.status === STATUS.UNREACHABLE),
  };
  summary.needsHuman = summary.tradeOff + summary.late + summary.unreachable;
  log(AGENT, 'done', `${summary.okDirect + summary.okConnecting}/${summary.total} lanes fully routed; ${summary.needsHuman} need a decision`, 'success', summary);
  return { lanes: results, summary };
}

/**
 * Human decision on a flagged lane.
 * decision: { action: 'accept' } | { action: 'alternative', index } | { action: 'decline', note? }
 */
export function decideLane(lane, decision, reviewer = 'RFP team') {
  const r = lane.routing;
  let routing;
  if (decision.action === 'accept') routing = { ...r };
  else if (decision.action === 'alternative') {
    const alt = r.alternatives[decision.index];
    if (!alt) throw new Error(`No alternative #${decision.index} for ${lane.laneId}`);
    routing = { ...r, route: alt, alternatives: [r.route, ...r.alternatives.filter((_, i) => i !== decision.index)].filter(Boolean) };
  } else if (decision.action === 'decline') routing = { ...r, route: null };
  else throw new Error(`Unknown action ${decision.action}`);
  routing.needsHuman = false;
  routing.decision = { ...decision, reviewer, at: new Date().toISOString() };
  log(AGENT, 'decided', `${reviewer}: ${lane.laneId} → ${decision.action}${routing.route ? ` ${fmt(routing.route)}` : ''}`, 'success');
  return { ...lane, routing };
}
