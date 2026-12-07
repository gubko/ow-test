// KickoffAgent: what happens when the customer accepts.
//   1. Guard against double processing (same reply / button clicked twice)
//   2. Schedule kickoff: 2 business days later, 10:00 America/Toronto, 30 min
//   3. Send a real calendar invite (.ics, METHOD:REQUEST) to the demo address
//   4. Log the proposal + acceptance + kickoff + agent timeline into SQLite
import { randomUUID } from 'node:crypto';
import { sendEmail, demoRecipient } from '../services/mailer.js';
import * as db from '../services/db.js';
import { log, getHistory } from '../events.js';

const AGENT = 'KickoffAgent';
const TZ = process.env.KICKOFF_TZ || 'America/Toronto';

/** Offset (minutes) of a time zone at a given instant, e.g. -300 for Toronto in winter. */
function tzOffsetMinutes(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(date).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUtc - date.getTime()) / 60000);
}

/** UTC Date for a wall-clock time in a time zone. */
function zonedTime(y, m, d, hh, mm, timeZone) {
  const guess = new Date(Date.UTC(y, m, d, hh, mm));
  const off = tzOffsetMinutes(guess, timeZone);
  const t = new Date(guess.getTime() - off * 60000);
  const off2 = tzOffsetMinutes(t, timeZone); // DST edge
  return off2 === off ? t : new Date(guess.getTime() - off2 * 60000);
}

/** Kickoff slot: N business days after `from` (in TZ), at hour:00 local, for `minutes`. */
export function kickoffSlot(from = new Date(), { businessDays = 2, hour = 10, minutes = 30, timeZone = TZ } = {}) {
  const local = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(from).split('-').map(Number);
  const d = new Date(Date.UTC(local[0], local[1] - 1, local[2]));
  let added = 0;
  while (added < businessDays) {
    d.setUTCDate(d.getUTCDate() + 1);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) added++;
  }
  const start = zonedTime(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, 0, timeZone);
  return { start, end: new Date(start.getTime() + minutes * 60000), timeZone };
}

const icsDate = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const icsText = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
const fold = (line) => line.match(/.{1,73}/g).join('\r\n '); // RFC 5545 line folding

export function buildIcs({ uid, start, end, summary, description, organizer, attendee }) {
  return [
    'BEGIN:VCALENDAR', 'PRODID:-//RFP Agent//EN', 'VERSION:2.0', 'CALSCALE:GREGORIAN', 'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${uid}`, `DTSTAMP:${icsDate(new Date())}`, `DTSTART:${icsDate(start)}`, `DTEND:${icsDate(end)}`,
    `SUMMARY:${icsText(summary)}`, `DESCRIPTION:${icsText(description)}`,
    `ORGANIZER;CN=RFP Response Team:mailto:${organizer}`,
    `ATTENDEE;CN=Customer;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${attendee}`,
    'STATUS:CONFIRMED', 'SEQUENCE:0',
    'BEGIN:VALARM', 'TRIGGER:-PT15M', 'ACTION:DISPLAY', 'DESCRIPTION:Kickoff in 15 minutes', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ].map(fold).join('\r\n');
}

/**
 * @param {object} state  { rfpId, lanes, quote } (as saved by step 4)
 * @param {object} acceptance { via: 'email'|'manual', key?: string, note?: string, reviewer?: string }
 */
export async function handleAcceptance(state, acceptance) {
  const { rfpId, quote } = state;
  const key = acceptance.key || `manual:${rfpId}`;
  db.saveProposal({ rfpId, lanes: state.lanes, quote, status: 'sent' });

  const existing = db.getProposal(rfpId);
  if (existing?.status === 'accepted' || !db.claimMessage(key, rfpId)) {
    log(AGENT, 'duplicate', `Proposal ${rfpId} already accepted; no second kickoff sent`, 'warn');
    return { duplicate: true, proposal: existing };
  }

  log(AGENT, 'start', `Customer accepted ${rfpId} via ${acceptance.via}${acceptance.reviewer ? ` (${acceptance.reviewer})` : ''}`, 'success');
  const slot = kickoffSlot();
  const uid = `${randomUUID()}@rfp-agent.local`;
  const when = slot.start.toLocaleString('en-US', { timeZone: slot.timeZone, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  const s = quote.stats;
  const agenda = `Kickoff: RFP ${rfpId}

Agenda (30 min)
1. Confirm scope: ${s.served} lanes, est. $${Math.round(s.totalValue).toLocaleString('en-US')}
2. Review exceptions: ${s.partialServices} lanes without every requested service, ${s.overDeadline} over max transit, ${s.notServed} not served
3. First shipment dates, booking process and contacts
4. Documentation for special cargo (dangerous goods, temperature control, high value)`;

  const ics = buildIcs({
    uid, start: slot.start, end: slot.end,
    summary: `Kickoff: Air freight RFP ${rfpId}`,
    description: agenda,
    organizer: process.env.GMAIL_USER || demoRecipient(),
    attendee: demoRecipient(),
  });

  const sent = await sendEmail({
    audience: 'Customer',
    subject: `Kickoff meeting: RFP ${rfpId}, ${when}`,
    text: `Hi ${quote.contact},\n\nThank you for accepting our proposal for RFP ${rfpId}. We've scheduled a kickoff for ${when}. The calendar invitation is attached.\n\n${agenda}\n\nKind regards,\nRFP Response Team`,
    rfpId,
    inReplyTo: quote.sent?.id,
    extra: { icalEvent: { filename: 'kickoff.ics', method: 'REQUEST', content: ics } },
  });
  log(AGENT, 'invite', `Kickoff invite sent for ${when}`, 'success');

  const kickoff = { start: slot.start.toISOString(), end: slot.end.toISOString(), uid };
  db.markAccepted(rfpId, { via: acceptance.via, note: acceptance.note ?? acceptance.reviewer, kickoff });
  db.saveEvents(rfpId, getHistory());
  log(AGENT, 'done', `Proposal ${rfpId} logged to the database as accepted`, 'success');
  return { duplicate: false, kickoff: { ...kickoff, when }, invite: sent, ics, proposal: db.getProposal(rfpId) };
}
