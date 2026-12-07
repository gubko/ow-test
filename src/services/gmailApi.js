// Gmail API over OAuth (no app password needed).
//
// One-time setup: put the Desktop OAuth client JSON at credentials/google-oauth.json,
// then run `npm run gmail-auth` to sign in; the refresh token goes to credentials/gmail-token.json.
// Scopes: send mail + read mail (to detect the customer's ACCEPT reply).
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { OAuth2Client } from 'google-auth-library';
import nodemailer from 'nodemailer';

export const CRED_PATH = process.env.GOOGLE_OAUTH_CLIENT || 'credentials/google-oauth.json';
export const TOKEN_PATH = process.env.GMAIL_TOKEN || 'credentials/gmail-token.json';
export const SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
];
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

export function readClientSecrets() {
  if (!existsSync(CRED_PATH)) throw new Error(`Missing ${CRED_PATH}: download the Desktop OAuth client JSON from Google Cloud and save it there`);
  const j = JSON.parse(readFileSync(CRED_PATH, 'utf8'));
  const c = j.installed || j.web;
  if (!c?.client_id) throw new Error(`${CRED_PATH} is not an OAuth client file`);
  return c;
}

export const isConfigured = () => existsSync(CRED_PATH) && existsSync(TOKEN_PATH);

let client;
function getClient() {
  if (client) return client;
  const c = readClientSecrets();
  client = new OAuth2Client({ clientId: c.client_id, clientSecret: c.client_secret });
  const tokens = JSON.parse(readFileSync(TOKEN_PATH, 'utf8'));
  client.setCredentials(tokens);
  // Persist refreshed tokens so the refresh token keeps working across runs.
  client.on('tokens', (t) => {
    const merged = { ...JSON.parse(readFileSync(TOKEN_PATH, 'utf8')), ...t };
    writeFileSync(TOKEN_PATH, JSON.stringify(merged, null, 2));
  });
  return client;
}

export function saveTokens(tokens) {
  mkdirSync(TOKEN_PATH.split('/').slice(0, -1).join('/') || '.', { recursive: true });
  writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2), { mode: 0o600 });
}

async function api(path, { method = 'GET', data, params } = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params ?? {})) if (v != null) url.searchParams.set(k, v);
  try {
    const res = await getClient().request({ url: url.toString(), method, data });
    return res.data;
  } catch (err) {
    const status = err.response?.status ?? err.status;
    const msg = err.response?.data?.error?.message || err.message;
    if (/invalid_grant/.test(msg)) throw Object.assign(new Error('Gmail sign-in expired. Run "npm run gmail-auth" again.'), { status: 401 });
    throw Object.assign(new Error(`Gmail API ${status ?? ''}: ${msg}`), { status });
  }
}

export const getProfile = () => api('/profile');

// Build the raw MIME message with nodemailer (handles HTML, attachments, calendar invites, threading headers).
const composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });

/** mail: nodemailer message options (from, to, subject, text, html, icalEvent, attachments, headers, inReplyTo...) */
export async function sendMail(mail, { threadId } = {}) {
  const { message } = await composer.sendMail(mail);
  const raw = Buffer.from(message).toString('base64url');
  return api('/messages/send', { method: 'POST', data: { raw, ...(threadId ? { threadId } : {}) } });
}

export const listMessages = (q, maxResults = 20) => api('/messages', { params: { q, maxResults } });
export const getMessage = (id) => api(`/messages/${id}`, { params: { format: 'full' } });

/** Plain-text body + headers of a message (walks multipart). */
export function messageText(msg) {
  const headers = Object.fromEntries((msg.payload?.headers ?? []).map((h) => [h.name.toLowerCase(), h.value]));
  const parts = [];
  (function walk(p) {
    if (!p) return;
    if (p.mimeType === 'text/plain' && p.body?.data) parts.push(Buffer.from(p.body.data, 'base64url').toString('utf8'));
    (p.parts ?? []).forEach(walk);
  })(msg.payload);
  if (!parts.length && msg.payload?.body?.data) parts.push(Buffer.from(msg.payload.body.data, 'base64url').toString('utf8'));
  return { headers, text: parts.join('\n'), threadId: msg.threadId, id: msg.id, internalDate: Number(msg.internalDate) };
}
