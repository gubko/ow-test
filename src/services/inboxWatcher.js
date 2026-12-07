// InboxWatcher: looks for the customer's reply to the proposal.
//
// Works with either email mode:
//   smtp      → IMAP (imap.gmail.com) with the same app password
//   gmail-api → Gmail API search
// A reply counts as ACCEPT only if the customer's OWN text (quoted original removed)
// contains the word ACCEPT. Any other reply is surfaced to a person.
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { emailMode } from './mailer.js';
import * as gmail from './gmailApi.js';
import { log } from '../events.js';

const AGENT = 'InboxWatcher';

/** Remove quoted original from a reply (">" lines and everything after "On … wrote:"). */
export function ownText(body) {
  const lines = String(body || '').replace(/\r/g, '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    // "On Mon, Dec 7, 2026 at 2:33 PM RFP Agent <x@y> wrote:" can wrap over two lines
    if (/^\s*On .+wrote:\s*$/i.test(l) || (/^\s*On .+/i.test(l) && /wrote:\s*$/i.test(lines[i + 1] ?? ''))) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(l) || /^_{5,}/.test(l)) break;
    if (/^\s*>/.test(l)) continue;
    out.push(l);
  }
  return out.join('\n').trim();
}

/** 'accept' | 'decline' | 'other' */
export function classifyReply(body) {
  const t = ownText(body);
  if (/\b(not|don'?t|do not|cannot|can'?t|won'?t)\s+accept/i.test(t)) return { kind: 'other', text: t };
  if (/\baccept(ed)?\b/i.test(t)) return { kind: 'accept', text: t };
  if (/\b(decline|reject|no thanks|not interested)\b/i.test(t)) return { kind: 'decline', text: t };
  return { kind: 'other', text: t };
}

const subjectKey = (rfpId) => `Proposal for RFP ${rfpId}`;

async function findRepliesImap(rfpId, since) {
  const client = new ImapFlow({
    host: 'imap.gmail.com', port: 993, secure: true, logger: false,
    auth: { user: process.env.GMAIL_USER, pass: (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '') },
  });
  await client.connect();
  const found = [];
  try {
    // "All Mail" includes replies you send from the same account (the demo setup).
    const boxes = await client.list();
    const all = boxes.find((b) => b.specialUse === '\\All')?.path || 'INBOX';
    const lock = await client.getMailboxLock(all);
    try {
      const uids = await client.search({ since: new Date(since), subject: subjectKey(rfpId) }, { uid: true });
      for (const uid of uids || []) {
        const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
        const p = await simpleParser(msg.source);
        if (p.headers.get('x-rfp-agent')) continue; // our own outgoing email
        found.push({ key: p.messageId || `imap-${uid}`, from: p.from?.text, date: p.date?.toISOString(), subject: p.subject, body: p.text || '' });
      }
    } finally { lock.release(); }
  } finally { await client.logout().catch(() => {}); }
  return found;
}

async function findRepliesGmailApi(rfpId, since) {
  const after = Math.floor(new Date(since).getTime() / 1000);
  const res = await gmail.listMessages(`subject:"${subjectKey(rfpId)}" after:${after}`, 20);
  const found = [];
  for (const { id } of res.messages ?? []) {
    const m = gmail.messageText(await gmail.getMessage(id));
    if (m.headers['x-rfp-agent']) continue;
    found.push({ key: m.headers['message-id'] || `gmail-${id}`, from: m.headers.from, date: new Date(m.internalDate).toISOString(), subject: m.headers.subject, body: m.text });
  }
  return found;
}

/** One check of the mailbox. Returns classified replies, oldest first. */
export async function checkForReplies(rfpId, since) {
  const mode = emailMode();
  if (mode === 'dry-run') { log(AGENT, 'skip', 'No email configured: use the "Customer accepted" button', 'warn'); return []; }
  log(AGENT, 'check', `Checking mailbox (${mode}) for replies to "${subjectKey(rfpId)}"`);
  const replies = mode === 'gmail-api' ? await findRepliesGmailApi(rfpId, since) : await findRepliesImap(rfpId, since);
  return replies.map((r) => ({ ...r, ...classifyReply(r.body) })).sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

/**
 * Poll until an ACCEPT arrives or timeout. Non-accept replies are reported once each via onOther.
 * @returns {{ stop(): void, done: Promise<object|null> }}
 */
export function watchForAcceptance({ rfpId, since, intervalMs = 30000, timeoutMs = 15 * 60 * 1000, onOther = () => {}, seen = new Set() }) {
  let timer, stopped = false, resolveDone;
  const done = new Promise((r) => (resolveDone = r));
  const deadline = Date.now() + timeoutMs;
  const tick = async () => {
    if (stopped) return;
    try {
      for (const r of await checkForReplies(rfpId, since)) {
        if (seen.has(r.key)) continue;
        seen.add(r.key);
        if (r.kind === 'accept') { log(AGENT, 'accept', `Customer replied ACCEPT (${r.from})`, 'success'); stopped = true; return resolveDone(r); }
        log(AGENT, r.kind, `Customer replied without ACCEPT: "${r.text.slice(0, 120)}": a person should respond`, 'human');
        onOther(r);
      }
    } catch (err) {
      log(AGENT, 'error', `Mailbox check failed: ${err.message}. Will retry.`, 'warn');
    }
    if (Date.now() > deadline) { log(AGENT, 'timeout', 'Stopped waiting for a reply. Use the "Customer accepted" button if needed.', 'human'); stopped = true; return resolveDone(null); }
    timer = setTimeout(tick, intervalMs);
  };
  tick();
  return { stop: () => { stopped = true; clearTimeout(timer); resolveDone(null); }, done };
}
