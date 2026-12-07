import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.LOG_TO_CONSOLE = '0';
process.env.DB_PATH = ':memory:';
process.env.EMAIL_MODE = 'dry-run';
const { kickoffSlot, buildIcs, handleAcceptance } = await import('../src/agents/kickoffAgent.js');
const { classifyReply, ownText } = await import('../src/services/inboxWatcher.js');
const db = await import('../src/services/db.js');

test('kickoff = 2 business days later, 10:00 Toronto (EST = 15:00 UTC), skips weekend', () => {
  const thu = kickoffSlot(new Date('2026-12-10T20:00:00Z')); // Thu 15:00 Toronto
  assert.equal(thu.start.toISOString(), '2026-12-14T15:00:00.000Z'); // Mon
  const mon = kickoffSlot(new Date('2026-12-07T19:00:00Z'));
  assert.equal(mon.start.toISOString(), '2026-12-09T15:00:00.000Z'); // Wed
  const summer = kickoffSlot(new Date('2026-07-06T15:00:00Z')); // EDT
  assert.equal(summer.start.toISOString(), '2026-07-08T14:00:00.000Z');
  assert.equal(thu.end - thu.start, 30 * 60000);
});

test('ICS invite is a valid REQUEST with folded lines', () => {
  const ics = buildIcs({ uid: 'u1', start: new Date('2026-12-09T15:00:00Z'), end: new Date('2026-12-09T15:30:00Z'), summary: 'Kickoff, RFP 1', description: 'x'.repeat(200), organizer: 'a@b.com', attendee: 'c@d.com' });
  assert.match(ics, /METHOD:REQUEST/);
  assert.match(ics, /DTSTART:20261209T150000Z/);
  assert.match(ics, /SUMMARY:Kickoff\\, RFP 1/);
  assert.ok(ics.split('\r\n').every((l) => l.length <= 75));
});

test('reply classification ignores the quoted proposal text', () => {
  const gmailReply = 'ACCEPT\n\nOn Mon, Dec 7, 2026 at 2:33 PM RFP Agent <a@b.com>\nwrote:\n> TO ACCEPT: reply to this email with the word ACCEPT.';
  assert.equal(classifyReply(gmailReply).kind, 'accept');
  assert.equal(ownText(gmailReply), 'ACCEPT');
  assert.equal(classifyReply('Can you do better on L004?\n\n> reply with the word ACCEPT').kind, 'other');
  assert.equal(classifyReply('We accept the proposal, thanks!').kind, 'accept');
  assert.equal(classifyReply("We can't accept these prices").kind, 'other');
  assert.equal(classifyReply('We decline, thank you').kind, 'decline');
});

test('acceptance: invite + DB row; second acceptance is ignored', async () => {
  const lanes = [
    { laneId: 'L001', origin: 'AAA', destination: 'BBB', tons: 10, maxTransitDays: 5, requirements: ['Dangerous goods'], routing: { status: 'OK' } },
    { laneId: 'L002', origin: 'FAI', destination: 'SIN', tons: 3, maxTransitDays: 9, requirements: [], routing: { status: 'UNREACHABLE' } },
  ];
  const quote = {
    contact: 'Maya', subject: 'Proposal', text: 't', sentAt: '2026-12-07T19:33:00Z',
    stats: { total: 2, served: 1, notServed: 1, allServices: 1, partialServices: 0, overDeadline: 0, totalValue: 15000 },
    lines: [
      { laneId: 'L001', served: true, route: 'AAA → BBB', transitDays: 3, fulfilled: ['Dangerous goods'], notFulfilled: [], pricePerTon: 1500, total: 15000 },
      { laneId: 'L002', served: false },
    ],
  };
  const r = await handleAcceptance({ rfpId: 'T-1', lanes, quote }, { via: 'email', key: '<m1>', note: 'ACCEPT' });
  assert.equal(r.duplicate, false);
  assert.match(r.ics, /BEGIN:VEVENT/);
  assert.equal(r.invite.status, 'dry-run');
  const p = db.getProposal('T-1');
  assert.equal(p.status, 'accepted'); assert.equal(p.accepted_via, 'email'); assert.ok(p.kickoff_start);
  const rows = db.query('SELECT * FROM proposal_lanes WHERE rfp_id=? ORDER BY lane_id', 'T-1');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].price_per_ton_usd, 1500); assert.equal(rows[1].served, 0);
  assert.ok(db.query('SELECT COUNT(*) n FROM events WHERE rfp_id=?', 'T-1')[0].n > 0);
  const again = await handleAcceptance({ rfpId: 'T-1', lanes, quote }, { via: 'manual' });
  assert.equal(again.duplicate, true);
});
