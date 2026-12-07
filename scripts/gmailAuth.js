// One-time Gmail sign-in (OAuth, Desktop app flow).
// Run: npm run gmail-auth  → a browser opens → sign in → allow → token saved to credentials/gmail-token.json
import 'dotenv/config';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { OAuth2Client } from 'google-auth-library';
import { readClientSecrets, saveTokens, SCOPES, TOKEN_PATH, CRED_PATH } from '../src/services/gmailApi.js';

let secrets;
try { secrets = readClientSecrets(); } catch (e) { console.error('✗', e.message); process.exit(1); }

const server = http.createServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const redirectUri = `http://127.0.0.1:${server.address().port}`;
const client = new OAuth2Client({ clientId: secrets.client_id, clientSecret: secrets.client_secret, redirectUri });
const url = client.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: SCOPES });

console.log(`Using client from ${CRED_PATH}\nOpening browser to sign in… If it doesn't open, paste this URL:\n\n${url}\n`);
spawn(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open', [url], { stdio: 'ignore', shell: process.platform === 'win32' }).on('error', () => {});

const timer = setTimeout(() => { console.error('✗ Timed out waiting for sign-in (5 min).'); process.exit(1); }, 5 * 60 * 1000);

server.on('request', async (req, res) => {
  const q = new URL(req.url, redirectUri).searchParams;
  if (!q.get('code') && !q.get('error')) { res.end(); return; }
  try {
    if (q.get('error')) throw new Error(q.get('error'));
    const { tokens } = await client.getToken(q.get('code'));
    if (!tokens.refresh_token) throw new Error('No refresh token returned. Remove the app at myaccount.google.com/permissions and run again.');
    saveTokens(tokens);
    res.end('Gmail connected. You can close this tab and return to the terminal.');
    console.log(`✓ Signed in. Token saved to ${TOKEN_PATH}\nNext: npm run check-email`);
    clearTimeout(timer); server.close(); process.exit(0);
  } catch (e) {
    res.end(`Sign-in failed: ${e.message}`);
    console.error('✗ Sign-in failed:', e.message);
    clearTimeout(timer); server.close(); process.exit(1);
  }
});
