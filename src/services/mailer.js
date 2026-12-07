// Mailer: real email sending, locked to ONE demo recipient.
//
// Transport (picked automatically):
//   1. 'gmail-api' : Gmail API with OAuth (credentials/google-oauth.json + credentials/gmail-token.json)
//   2. 'smtp'      : Gmail SMTP with an app password (GMAIL_USER + GMAIL_APP_PASSWORD)
//   3. 'dry-run'   : nothing configured, or no DEMO_RECIPIENT → emails saved to out/outbox/
//
// Safety lock: every email goes to DEMO_RECIPIENT, whatever the intended audience.
// The intended audience is shown in the subject: "[TO: Pricing Team] ...", "[TO: Customer] ...".
import nodemailer from 'nodemailer';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { log } from '../events.js';
import * as gmail from './gmailApi.js';

const AGENT = 'Mailer';
const outbox = []; // every email the app has produced (sent or dry-run), newest last

export const demoRecipient = () => process.env.DEMO_RECIPIENT || '(DEMO_RECIPIENT not set)';
export function emailMode() {
  if (process.env.EMAIL_MODE) return process.env.EMAIL_MODE; // force: gmail-api | smtp | dry-run
  if (!process.env.DEMO_RECIPIENT) return 'dry-run'; // never send without an explicit demo inbox
  if (gmail.isConfigured()) return 'gmail-api';
  if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) return 'smtp';
  return 'dry-run';
}
export const isLive = () => emailMode() !== 'dry-run';
export const getOutbox = () => [...outbox];

let smtp, senderAddress;
const getSmtp = () =>
  (smtp ??= nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER, pass: (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '') },
  }));

async function sender() {
  if (senderAddress) return senderAddress;
  senderAddress = emailMode() === 'gmail-api' ? (await gmail.getProfile()).emailAddress : process.env.GMAIL_USER;
  return senderAddress;
}

const RETRYABLE = (err) => {
  const s = Number(err.status ?? err.responseCode);
  if (s === 429 || s >= 500) return true;
  return /ETIMEDOUT|ECONNRESET|ECONNECTION|ESOCKET|EAI_AGAIN/.test(String(err.code ?? err.message));
};

/**
 * @param {object} m
 * @param {string} m.audience  who this email is really for: 'Pricing Team', 'Customer', 'RFP Team'
 * @param {string} m.subject
 * @param {string} m.text
 * @param {string} [m.html]
 * @param {string} [m.inReplyTo]  Message-ID this replies to (keeps Gmail threads together)
 * @param {'outbound'|'inbound-mock'} [m.direction]
 * @param {object} [m.extra]      extra nodemailer options, e.g. { icalEvent, attachments }
 */
export async function sendEmail({ audience, subject, text, html, inReplyTo, direction = 'outbound', rfpId, extra = {} }) {
  const mode = emailMode();
  const to = demoRecipient();
  const tag = direction === 'inbound-mock' ? `[FROM: ${audience} (mock)]` : `[TO: ${audience}]`;
  const fullSubject = `${tag} ${subject}`;
  const messageId = `<${randomUUID()}@rfp-agent.local>`;
  const record = { id: messageId, ts: new Date().toISOString(), direction, audience, to, subject: fullSubject, text, html, inReplyTo, rfpId, mode, status: 'pending' };
  outbox.push(record);

  if (mode === 'dry-run') {
    mkdirSync('out/outbox', { recursive: true });
    const file = `out/outbox/${record.ts.replace(/[:.]/g, '-')}_${audience.replace(/\W+/g, '_')}.txt`;
    writeFileSync(file, `To: ${to}\nSubject: ${fullSubject}\n\n${text}`);
    record.status = 'dry-run';
    log(AGENT, 'dry-run', `No email configured: saved "${fullSubject}" to ${file}`, 'warn');
    return record;
  }

  const mail = {
    from: `RFP Agent <${await sender()}>`,
    to, // locked: never anything else
    subject: fullSubject,
    text,
    html,
    messageId,
    headers: { 'X-RFP-Id': rfpId ?? '', 'X-RFP-Audience': audience, 'X-RFP-Agent': '1' },
    ...(inReplyTo ? { inReplyTo, references: [inReplyTo] } : {}),
    ...extra,
  };

  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      if (mode === 'gmail-api') {
        const r = await gmail.sendMail(mail);
        record.gmailId = r.id; record.threadId = r.threadId;
      } else {
        await getSmtp().sendMail(mail);
      }
      record.status = 'sent';
      log(AGENT, 'sent', `"${fullSubject}" → ${to} (${mode})`, 'success');
      return record;
    } catch (err) {
      if (attempt < 2 && RETRYABLE(err)) {
        log(AGENT, 'retry', `${mode} error (${err.status ?? err.code ?? ''} ${err.message}); retrying`, 'warn');
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        continue;
      }
      record.status = 'failed';
      record.error = err.message;
      log(AGENT, 'failed', `Could not send "${fullSubject}": ${err.message}`, 'error');
      throw err;
    }
  }
}
