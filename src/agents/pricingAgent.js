// PricingAgent: the loop with the client's Pricing team.
//
//   1. draftPricingRequest()   builds the request email (lanes, routes, services, tons)
//   2. [HUMAN] RFP team reviews the draft → sendPricingRequest()
//   3. mockPricingTeamReply()  simulates the Pricing team's free-text answer (AI, rules fallback)
//   4. extractPrices()         AI reads the reply → price per lane; cross-checked by a parser
//                              and a sanity range; gaps and conflicts are flagged
//   5. [HUMAN] RFP team approves / edits prices → approvePrices()
import { callLLM, AllProvidersDownError } from '../llm/index.js';
import { sendEmail } from '../services/mailer.js';
import { log } from '../events.js';

const AGENT = 'PricingAgent';
const MOCK = 'PricingTeam(mock)';

// ---- Reference price model --------------------------------------------------------
// Used to (a) give the mock Pricing team realistic numbers and (b) sanity-check
// extracted prices. It is NOT what gets quoted: the Pricing team's price is.
const SURCHARGE = {
  'Temperature controlled (2-8 C)': 420,
  'Dangerous goods': 380,
  'High-value security': 300,
  'Fragile handling': 160,
  'Oversized cargo': 260,
};
export function referencePrice(lane) {
  const r = lane.routing.route;
  let p = 950 + 42 * r.totalDays + 140 * (r.legs.length - 1);
  for (const s of r.covered) p += SURCHARGE[s] ?? 0;
  if (lane.tons >= 50) p *= 0.94; // volume discount
  return Math.round(p / 5) * 5;
}

/** Lanes that go to Pricing: anything with a route (not unreachable / declined). */
const lanesToPrice = (lanes) => lanes.filter((l) => l.routing?.route);

// ---- 1. Draft request ---------------------------------------------------------------
export function draftPricingRequest(rfpId, lanes) {
  const priced = lanesToPrice(lanes);
  const rows = priced.map((l) => {
    const r = l.routing.route;
    return {
      laneId: l.laneId,
      od: `${l.origin}→${l.destination}`,
      route: r.airports.join('→'),
      days: r.totalDays,
      tons: l.tons,
      services: r.covered.join('; ') || 'General cargo',
      dropped: r.missing.map((m) => m.service).join('; '),
    };
  });

  const text = [
    `Hi Pricing team,`,
    ``,
    `Please recommend a price per ton (USD) for each lane below for RFP ${rfpId}.`,
    `Prices should include the listed special services on every leg.`,
    ``,
    ...rows.map((x) => `${x.laneId} | ${x.od} | via ${x.route} | ${x.days} days | ${x.tons} t | ${x.services}`),
    ``,
    `Thanks,`,
    `RFP Response Team`,
  ].join('\n');

  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const html = `<p>Hi Pricing team,</p><p>Please recommend a <b>price per ton (USD)</b> for each lane below for RFP <b>${esc(rfpId)}</b>. Prices should include the listed special services on every leg.</p>
<table border="1" cellpadding="4" cellspacing="0" style="border-collapse:collapse;font-family:Arial;font-size:12px">
<tr style="background:#eee"><th>Lane</th><th>O→D</th><th>Route</th><th>Days</th><th>Tons</th><th>Services to include</th></tr>
${rows.map((x) => `<tr><td>${x.laneId}</td><td>${esc(x.od)}</td><td>${esc(x.route)}</td><td>${x.days}</td><td>${x.tons}</td><td>${esc(x.services)}</td></tr>`).join('\n')}
</table><p>Thanks,<br>RFP Response Team</p>`;

  log(AGENT, 'draft', `Drafted pricing request for ${rows.length} lanes (${lanes.length - rows.length} without a route excluded)`);
  log(AGENT, 'review', 'Pricing request ready: RFP team to review before sending', 'human');
  return { rfpId, subject: `RFP ${rfpId}: pricing request for ${rows.length} lanes`, text, html, laneIds: rows.map((r) => r.laneId), approved: false };
}

// ---- 2. Send (after human approval) -----------------------------------------------
export async function sendPricingRequest(draft, reviewer = 'RFP team') {
  log(AGENT, 'approved', `${reviewer} approved the pricing request`, 'success');
  const sent = await sendEmail({ audience: 'Pricing Team', subject: draft.subject, text: draft.text, html: draft.html, rfpId: draft.rfpId });
  return { ...draft, approved: true, sent };
}

// ---- 3. Mock Pricing team reply -----------------------------------------------------
/** Lanes the mock Pricing team will NOT price (forces a human step in the demo): the 2 heaviest. */
function lanesHeldByPricing(lanes) {
  return [...lanes].sort((a, b) => b.tons - a.tons).slice(0, 2).map((l) => l.laneId);
}

function templateReply(rfpId, priced, held) {
  const forms = [
    (l, p) => `${l.laneId} (${l.origin}-${l.destination}): $${p.toLocaleString('en-US')}/t`,
    (l, p) => `For ${l.laneId} ${l.origin} to ${l.destination} we recommend USD ${p.toLocaleString('en-US')} per ton.`,
    (l, p) => `${l.laneId} ${l.origin}→${l.destination} — ${p} USD per tonne, includes the requested handling.`,
    (l, p) => `${l.laneId}: go with $${p.toLocaleString('en-US')} per ton.`,
  ];
  const lines = priced.map((l, i) => held.includes(l.laneId)
    ? `${l.laneId} (${l.origin}-${l.destination}): holding this one, we need a capacity check on the ${l.routing.route.airports.join('-')} rotation before we commit. Will revert.`
    : forms[i % forms.length](l, referencePrice(l)));
  return `Hi RFP team,\n\nPricing for RFP ${rfpId} below. All prices are per ton and include the special services listed in your request.\n\n${lines.join('\n')}\n\nShout if anything looks off.\n\nCheers,\nDana, Pricing`;
}

export async function mockPricingTeamReply(request, lanes) {
  const priced = lanesToPrice(lanes).filter((l) => request.laneIds.includes(l.laneId));
  const held = lanesHeldByPricing(priced);
  log(MOCK, 'thinking', `Mock Pricing team is preparing prices for ${priced.length} lanes`);

  const facts = priced.map((l) => held.includes(l.laneId)
    ? `${l.laneId} ${l.origin}-${l.destination}: NO PRICE: say you need a capacity check on ${l.routing.route.airports.join('-')} and will revert`
    : `${l.laneId} ${l.origin}-${l.destination}: ${referencePrice(l)} USD per ton`).join('\n');

  let text, source;
  try {
    const res = await callLLM({
      agent: MOCK,
      maxTokens: 8000,
      system: 'You are Dana, a busy air-freight pricing analyst replying to an internal email. Write a natural, slightly informal plain-text email. No markdown tables.',
      prompt: `Reply to the RFP team's pricing request for RFP ${request.rfpId}. Mention every lane by its lane ID (e.g. L004) and route, with exactly the price given below.
Vary the phrasing and number format across lines (e.g. "$1,240/t", "USD 1240 per ton", "1,240 USD per tonne"), group a few lanes in one sentence occasionally, and add one or two short commercial remarks. For lanes marked NO PRICE, give no number.
${facts}`,
    });
    text = res.text; source = res.provider;
  } catch (err) {
    if (!(err instanceof AllProvidersDownError)) throw err;
    text = templateReply(request.rfpId, priced, held); source = 'template';
    log(MOCK, 'fallback', 'AI unavailable: used template reply', 'warn');
  }

  const sent = await sendEmail({ audience: 'Pricing Team', direction: 'inbound-mock', subject: `Re: ${request.subject}`, text, inReplyTo: request.sent?.id, rfpId: request.rfpId });
  log(MOCK, 'replied', `Pricing team replied (${source})`, 'success');
  return { text, source, held, email: sent };
}

// ---- 4. Extract prices ----------------------------------------------------------------
const MONEY = /(?:\$|USD)\s*([\d][\d,]*(?:\.\d+)?)\s*(k)?|([\d][\d,]*(?:\.\d+)?)\s*(k)?\s*(?:USD|\$|dollars|\/\s*(?:t|ton|tonne)\b|per\s+(?:t|ton|tonne)\b)/i;
const toNum = (n, k) => Number(String(n).replace(/,/g, '')) * (k ? 1000 : 1);

/** Deterministic parser: for each lane ID, look at the text after it up to the next lane ID. */
export function parsePricesByRules(text, laneIds) {
  const out = {};
  const pending = [];
  const ids = [...text.matchAll(/\bL\d{3}\b/g)];
  ids.forEach((m, i) => {
    if (!laneIds.includes(m[0])) return;
    const seg = text.slice(m.index + m[0].length, ids[i + 1]?.index ?? text.length);
    const mm = seg.match(MONEY);
    if (mm && out[m[0]] == null) out[m[0]] = mm[1] ? toNum(mm[1], mm[2]) : toNum(mm[3], mm[4]);
    // "L010 and L011 both at $1,200/t": a lane ID followed only by connectors shares the next price
    else if (!mm && out[m[0]] == null && seg.replace(/\b[A-Z]{3}\b|[\s,&()\-→/]|\band\b|\bto\b/g, '').length === 0) pending.push(m[0]);
    if (mm && pending.length) { for (const p of pending) out[p] ??= out[m[0]]; pending.length = 0; }
  });
  return out;
}

export async function extractPrices(replyText, lanes, laneIds) {
  log(AGENT, 'extract', `Reading Pricing team reply for ${laneIds.length} lane prices`);
  const rules = parsePricesByRules(replyText, laneIds);
  let ai = null, provider = null;
  try {
    const res = await callLLM({
      agent: AGENT,
      json: true,
      maxTokens: 12000,
      system: 'You extract structured data from internal pricing emails. Respond with JSON only.',
      prompt: `Extract the recommended price per ton in USD for each lane ID from the email below.
Lane IDs requested: ${laneIds.join(', ')}
If a lane has no price (held, TBD, missing), use null and explain in "note".
Return {"prices":[{"laneId":"L001","pricePerTon":1234,"note":""}]}

EMAIL:
${replyText}`,
    });
    ai = Object.fromEntries((res.data?.prices ?? []).map((p) => [p.laneId, p]));
    provider = res.provider;
  } catch (err) {
    if (!(err instanceof AllProvidersDownError)) throw err;
    log(AGENT, 'fallback', 'AI unavailable: using rule-based parser only', 'warn');
  }

  const byId = new Map(lanes.map((l) => [l.laneId, l]));
  const prices = laneIds.map((id) => {
    const lane = byId.get(id);
    const ref = referencePrice(lane);
    const aiP = ai?.[id]?.pricePerTon ?? null;
    const ruleP = rules[id] ?? null;
    const price = ai ? aiP : ruleP;
    const issues = [];
    if (price == null) issues.push(ai?.[id]?.note ? `No price: ${ai[id].note}` : 'No price found in Pricing reply');
    if (ai && aiP != null && ruleP != null && Math.abs(aiP - ruleP) > 0.5) issues.push(`AI read $${aiP}, parser read $${ruleP}`);
    if (ai && aiP != null && ruleP == null) issues.push('Parser could not confirm the AI reading');
    if (price != null && (price < ref * 0.5 || price > ref * 2)) issues.push(`Outside expected range ($${Math.round(ref * 0.5)}–$${ref * 2})`);
    return { laneId: id, pricePerTon: price, currency: 'USD', source: ai ? `${provider}+parser` : 'parser', needsReview: issues.length > 0, issues, note: ai?.[id]?.note ?? '' };
  });

  const flagged = prices.filter((p) => p.needsReview);
  if (flagged.length) log(AGENT, 'review', `${flagged.length} lane price(s) need the RFP team: ${flagged.map((p) => p.laneId).join(', ')}`, 'human', flagged);
  log(AGENT, 'done', `${prices.length - flagged.length}/${prices.length} prices extracted cleanly`, 'success');
  return { prices, summary: { total: prices.length, clean: prices.length - flagged.length, needsReview: flagged.length, provider: provider ?? 'parser' } };
}

// ---- 5. Human approval --------------------------------------------------------------
/** overrides: { L045: 1520 } ; reviewer approves everything else as extracted. */
export function approvePrices(prices, overrides = {}, reviewer = 'RFP team') {
  const out = prices.map((p) => {
    if (overrides[p.laneId] != null) {
      log(AGENT, 'override', `${reviewer} set ${p.laneId} to $${overrides[p.laneId]}/t`, 'success');
      return { ...p, pricePerTon: Number(overrides[p.laneId]), source: 'human', needsReview: false, issues: [] };
    }
    return { ...p, needsReview: false };
  });
  const missing = out.filter((p) => p.pricePerTon == null);
  if (missing.length) throw new Error(`Cannot approve: no price for ${missing.map((p) => p.laneId).join(', ')}`);
  log(AGENT, 'approved', `${reviewer} approved ${out.length} lane prices`, 'success');
  return out;
}
