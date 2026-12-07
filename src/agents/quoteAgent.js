// QuoteAgent: builds the proposal email to the shipper.
//
// Design rule: numbers are never written by the AI. Routes, services and prices come
// straight from the routing + approved pricing data into a deterministic table.
// The AI only writes the short cover note (with a template fallback).
//
//   composeQuote()  → draft { text, html, lines[], issues[] }
//   [HUMAN] RFP team reviews, may edit the text → sendQuote()
import { callLLM, AllProvidersDownError } from '../llm/index.js';
import { sendEmail } from '../services/mailer.js';
import { log } from '../events.js';

const AGENT = 'QuoteAgent';
const usd = (n) => `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/** One quote line per RFP lane. */
function buildQuoteLines(lanes, prices) {
  const priceById = new Map(prices.map((p) => [p.laneId, p]));
  return lanes.map((l) => {
    const r = l.routing?.route;
    const p = priceById.get(l.laneId);
    if (!r) {
      return { laneId: l.laneId, od: `${l.origin}→${l.destination}`, tons: l.tons, served: false,
        reason: l.routing?.status === 'UNREACHABLE' ? 'We do not operate a route between these airports.' : 'Not offered in this proposal.' };
    }
    return {
      laneId: l.laneId,
      od: `${l.origin}→${l.destination}`,
      tons: l.tons,
      served: true,
      route: r.airports.join(' → '),
      transitDays: r.totalDays,
      maxTransitDays: l.maxTransitDays,
      overDeadline: r.totalDays > l.maxTransitDays,
      fulfilled: r.covered,
      notFulfilled: r.missing.map((m) => m.service),
      pricePerTon: p?.pricePerTon ?? null,
      total: p?.pricePerTon != null ? Math.round(p.pricePerTon * l.tons * 100) / 100 : null,
    };
  });
}

/** Guardrails checked before the quote can be sent. */
function validateQuote(lines, rfpLaneCount) {
  const issues = [];
  if (lines.length !== rfpLaneCount) issues.push(`Quote has ${lines.length} lanes but the RFP has ${rfpLaneCount}`);
  for (const x of lines.filter((l) => l.served)) {
    if (x.pricePerTon == null || !(x.pricePerTon > 0)) issues.push(`${x.laneId}: missing or invalid price`);
    if (!x.route) issues.push(`${x.laneId}: missing route`);
  }
  return issues;
}

function stats(lines) {
  const served = lines.filter((l) => l.served);
  return {
    total: lines.length,
    served: served.length,
    notServed: lines.length - served.length,
    allServices: served.filter((l) => !l.notFulfilled.length && !l.overDeadline).length,
    partialServices: served.filter((l) => l.notFulfilled.length && !l.overDeadline).length, // on time, some services missing
    overDeadline: served.filter((l) => l.overDeadline).length,
    totalValue: served.reduce((s, l) => s + (l.total ?? 0), 0),
  };
}

function templateCoverNote(contact, rfpId, s) {
  return `Hi ${contact},

Thank you for the opportunity to quote on RFP ${rfpId}. Please find our proposal below for ${s.served} of your ${s.total} lanes.

${s.allServices} lanes are offered with all requested special services within your transit time. ${s.partialServices ? `For ${s.partialServices} lanes we can offer the route but not every requested service; these are marked below. ` : ''}${s.overDeadline ? `${s.overDeadline} lanes exceed your maximum transit time and are offered with our best available transit. ` : ''}${s.notServed ? `We are unable to serve ${s.notServed} lanes on our current network.` : ''}`.replace(/\n{3,}/g, '\n\n').trim();
}

async function coverNote(contact, rfpId, s) {
  try {
    const res = await callLLM({
      agent: AGENT,
      maxTokens: 1500,
      system: 'You write concise, warm, professional B2B air-freight proposal emails. Plain text. No prices, no tables, no sign-off (it is added separately).',
      prompt: `Write the opening of a proposal email to ${contact} for RFP ${rfpId}. 2 short paragraphs, under 110 words.
Facts (use these numbers exactly, do not invent any others):
- Lanes requested: ${s.total}; lanes we can serve: ${s.served}; cannot serve: ${s.notServed}
- Served with all requested services on time: ${s.allServices}
- Served on time but missing some requested services: ${s.partialServices}
- Served but exceeding the requested maximum transit time (some of these also miss a service): ${s.overDeadline}
These three groups do not overlap and add up to ${s.served}.
Say the lane-by-lane details follow below. Be transparent about exceptions without apologising excessively.`,
    });
    const text = res.text.trim();
    if (text.length < 40) throw new AllProvidersDownError([{ provider: res.provider, message: 'cover note too short' }]);
    return { text, source: res.provider };
  } catch (err) {
    if (!(err instanceof AllProvidersDownError)) throw err;
    log(AGENT, 'fallback', 'AI unavailable: template cover note used', 'warn');
    return { text: templateCoverNote(contact, rfpId, s), source: 'template' };
  }
}

function renderText(cover, lines, rfpId, s) {
  const served = lines.filter((l) => l.served);
  const notServed = lines.filter((l) => !l.served);
  const laneBlock = served.map((l) => [
    `${l.laneId}  ${l.od}  |  ${l.tons} t`,
    `  Route: ${l.route}  (${l.transitDays} days${l.overDeadline ? `, exceeds your ${l.maxTransitDays}-day maximum` : ''})`,
    `  Special services provided: ${l.fulfilled.join(', ') || (l.notFulfilled.length ? 'none' : 'none requested (general cargo)')}`,
    ...(l.notFulfilled.length ? [`  NOT available on this route: ${l.notFulfilled.join(', ')}`] : []),
    `  Price: ${usd(l.pricePerTon)} per ton  (est. ${usd(l.total)} for ${l.tons} t)`,
  ].join('\n')).join('\n\n');
  return `${cover}

PROPOSAL: RFP ${rfpId}
${'='.repeat(60)}

${laneBlock}
${notServed.length ? `\nLANES WE CANNOT SERVE\n${'-'.repeat(60)}\n${notServed.map((l) => `${l.laneId}  ${l.od}: ${l.reason}`).join('\n')}\n` : ''}
Estimated total for all served lanes: ${usd(s.totalValue)}
Prices are in USD per ton of freight and include the special services listed for each lane.

TO ACCEPT: reply to this email with the word ACCEPT. We will then send a kickoff meeting invitation.

Kind regards,
RFP Response Team`;
}

function renderHtml(cover, lines, rfpId, s) {
  const served = lines.filter((l) => l.served);
  const notServed = lines.filter((l) => !l.served);
  const td = 'style="border:1px solid #ccc;padding:6px;vertical-align:top"';
  const rows = served.map((l) => `<tr>
<td ${td}><b>${l.laneId}</b><br>${esc(l.od)}</td>
<td ${td}>${esc(l.route)}</td>
<td ${td}${l.overDeadline ? ' title="exceeds max transit"' : ''}>${l.transitDays}${l.overDeadline ? ` <span style="color:#b45309">(max ${l.maxTransitDays})</span>` : ''}</td>
<td ${td}><span style="color:#15803d">${esc(l.fulfilled.join(', ') || (l.notFulfilled.length ? '' : 'General cargo'))}</span>${l.notFulfilled.length ? `<br><span style="color:#b91c1c">Not available: ${esc(l.notFulfilled.join(', '))}</span>` : ''}</td>
<td ${td} align="right">${l.tons}</td>
<td ${td} align="right"><b>${usd(l.pricePerTon)}</b></td>
<td ${td} align="right">${usd(l.total)}</td></tr>`).join('\n');
  return `<div style="font-family:Arial,sans-serif;font-size:13px;color:#111">
${cover.split(/\n\s*\n/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('\n')}
<h3 style="margin-top:20px">Proposal: RFP ${esc(rfpId)}</h3>
<table style="border-collapse:collapse;font-size:12px">
<tr style="background:#f3f4f6"><th ${td}>Lane</th><th ${td}>Route</th><th ${td}>Days</th><th ${td}>Special services</th><th ${td}>Tons</th><th ${td}>Price / ton</th><th ${td}>Est. total</th></tr>
${rows}
<tr style="background:#f3f4f6"><td ${td} colspan="6" align="right"><b>Estimated total</b></td><td ${td} align="right"><b>${usd(s.totalValue)}</b></td></tr>
</table>
${notServed.length ? `<h4>Lanes we cannot serve</h4><ul>${notServed.map((l) => `<li><b>${l.laneId}</b> ${esc(l.od)}: ${esc(l.reason)}</li>`).join('')}</ul>` : ''}
<p style="color:#555">Prices are in USD per ton of freight and include the special services listed for each lane.</p>
<p style="background:#ecfdf5;border:1px solid #10b981;padding:10px"><b>To accept:</b> reply to this email with the word <b>ACCEPT</b>. We will then send a kickoff meeting invitation.</p>
<p>Kind regards,<br>RFP Response Team</p></div>`;
}

/** Contact first name from the shipper emails (e.g. "Thanks, Maya"), else "there". */
function guessContact(lanes) {
  const counts = {};
  for (const l of lanes) {
    const m = l.email?.match(/(?:Thanks|Regards|Best|Cheers),?\s+([A-Z][a-z]+)\b|\b([A-Z][a-z]+)\s*$/);
    const name = m?.[1] || m?.[2];
    if (name && !['Thanks', 'Thank', 'You'].includes(name)) counts[name] = (counts[name] ?? 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'there';
}

export async function composeQuote({ rfpId, lanes, prices, contact = guessContact(lanes) }) {
  log(AGENT, 'start', `Composing proposal for ${lanes.length} lanes`);
  const lines = buildQuoteLines(lanes, prices);
  const s = stats(lines);
  const issues = validateQuote(lines, lanes.length);
  const cover = await coverNote(contact, rfpId, s);
  const draft = {
    rfpId, contact,
    subject: `Proposal for RFP ${rfpId}: ${s.served} air freight lanes`,
    text: renderText(cover.text, lines, rfpId, s),
    html: renderHtml(cover.text, lines, rfpId, s),
    coverSource: cover.source,
    lines, stats: s, issues,
  };
  if (issues.length) log(AGENT, 'blocked', `${issues.length} issue(s) must be fixed before sending: ${issues.slice(0, 3).join('; ')}`, 'error', issues);
  log(AGENT, 'review', `Proposal ready (${s.served} lanes, est. ${usd(s.totalValue)}): RFP team to review and send`, 'human');
  return draft;
}

/**
 * Send after human review. If the reviewer edited the text, the edited text is sent
 * (the HTML table is dropped so the email matches what they approved).
 */
export async function sendQuote(draft, { editedText, reviewer = 'RFP team' } = {}) {
  if (draft.issues.length) throw new Error(`Quote not sendable: ${draft.issues.join('; ')}`);
  const edited = editedText != null && editedText !== draft.text;
  log(AGENT, 'approved', `${reviewer} approved the proposal${edited ? ' (with edits)' : ''}`, 'success');
  const sent = await sendEmail({
    audience: 'Customer',
    subject: draft.subject,
    text: edited ? editedText : draft.text,
    html: edited ? undefined : draft.html,
    rfpId: draft.rfpId,
  });
  log(AGENT, 'waiting', 'Proposal sent. Waiting for the customer to reply ACCEPT', 'human');
  return { ...draft, sent, sentAt: sent.ts, edited };
}
