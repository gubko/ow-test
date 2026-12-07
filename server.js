// RFP Agent web app: Express API + static UI + live agent event stream (SSE).
// Run: npm start  → http://localhost:3000
import 'dotenv/config';
import express from 'express';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { bus, log, getHistory, clearHistory, loadHistory } from './src/events.js';
import { providerStatus } from './src/llm/index.js';
import { loadWorkbook, SERVICES } from './src/data/loadWorkbook.js';
import { extractRequirements, confirmRequirements } from './src/agents/requirementsAgent.js';
import { routeAll, decideLane } from './src/agents/routingAgent.js';
import { draftPricingRequest, sendPricingRequest, mockPricingTeamReply, extractPrices, approvePrices, referencePrice } from './src/agents/pricingAgent.js';
import { composeQuote, sendQuote } from './src/agents/quoteAgent.js';
import { handleAcceptance } from './src/agents/kickoffAgent.js';
import { watchForAcceptance, checkForReplies } from './src/services/inboxWatcher.js';
import { emailMode, demoRecipient } from './src/services/mailer.js';
import * as db from './src/services/db.js';

const PORT = Number(process.env.PORT || 3000);
const SESSION_FILE = process.env.SESSION_FILE || 'out/session.json';
const SAMPLE = 'data/Air_Freight_RFP_Mock_Data.xlsx';
const ORCH = 'Orchestrator';

// ---- Session state (one active RFP; persisted so a restart doesn't lose the demo) ----
const STAGES = ['upload', 'requirements', 'routing', 'pricing-request', 'pricing-review', 'proposal', 'awaiting', 'accepted'];
let S = fresh();
function fresh() {
  return { rfpId: null, stage: 'upload', busy: null, error: null, source: null, lanes: [], legs: [], reqSummary: null, routeSummary: null,
    pricingDraft: null, pricingRequest: null, pricingReply: null, prices: null, priceSummary: null, approvedPrices: null,
    quoteDraft: null, quote: null, inbox: { watching: false, lastCheck: null, replies: [] }, acceptance: null };
}
if (existsSync(SESSION_FILE)) {
  try { S = { ...fresh(), ...JSON.parse(readFileSync(SESSION_FILE, 'utf8')), busy: null }; S.inbox.watching = false; loadHistory(S.events); } catch {}
}
function save() {
  S.version = (S.version ?? 0) + 1;
  mkdirSync('out', { recursive: true });
  writeFileSync(SESSION_FILE, JSON.stringify({ ...S, events: getHistory() })); // timeline survives restarts
  bus.emit('state');
}
const needsHuman = () => ({
  requirements: S.lanes.filter((l) => l.needsReview).length,
  routing: S.lanes.filter((l) => l.routing?.needsHuman).length,
  pricing: (S.prices ?? []).filter((p) => p.needsReview).length,
});

/** Run a long agent step in the background; the UI follows via SSE. */
function runStep(label, fn) {
  if (S.busy) throw Object.assign(new Error(`Busy: ${S.busy}`), { status: 409 });
  S.busy = label; S.error = null; save();
  log(ORCH, 'step', label);
  (async () => {
    try { await fn(); }
    catch (err) { S.error = err.message; log(ORCH, 'error', `${label} failed: ${err.message}`, 'error'); }
    finally { S.busy = null; save(); }
  })();
}

// ---- Inbox watcher ------------------------------------------------------------------
let watcher = null;
function startWatcher() {
  if (watcher || emailMode() === 'dry-run' || S.stage !== 'awaiting') return;
  S.inbox.watching = true; save();
  const seen = new Set(S.inbox.replies.map((r) => r.key));
  watcher = watchForAcceptance({
    rfpId: S.rfpId, since: S.quote.sentAt, seen,
    intervalMs: Number(process.env.INBOX_POLL_MS ?? 15000), timeoutMs: 60 * 60 * 1000,
    onOther: (r) => { S.inbox.replies.push(pick(r)); save(); },
  });
  watcher.done.then(async (r) => {
    watcher = null; S.inbox.watching = false; save();
    if (r && S.stage === 'awaiting') {
      S.inbox.replies.push(pick(r));
      await accept({ via: 'email', key: r.key, note: `${r.from}: ${r.text.slice(0, 500)}` });
    }
  });
}
const pick = (r) => ({ key: r.key, from: r.from, date: r.date, kind: r.kind, text: r.text.slice(0, 1000) });
bus.on('event', (e) => { if (e.agent === 'InboxWatcher' && e.action === 'check') { S.inbox.lastCheck = e.ts; bus.emit('state'); } });

async function accept(acceptance) {
  const res = await handleAcceptance({ rfpId: S.rfpId, lanes: S.lanes, quote: S.quote }, acceptance);
  if (!res.duplicate) {
    S.acceptance = { ...acceptance, at: new Date().toISOString(), kickoff: res.kickoff, inviteStatus: res.invite.status };
    S.stage = 'accepted';
    log(ORCH, 'complete', `RFP ${S.rfpId} closed: proposal accepted, kickoff ${res.kickoff.when}`, 'success');
  }
  save();
}

// ---- API ----------------------------------------------------------------------------
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static('public'));
const h = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { if (!res.headersSent) res.status(e.status || 400).json({ error: e.message }); } };
const ok = (res) => res.json({ ok: true });
const lane = (id) => { const i = S.lanes.findIndex((l) => l.laneId === id); if (i < 0) throw new Error(`Unknown lane ${id}`); return i; };
const requireStage = (...st) => { if (!st.includes(S.stage)) throw new Error(`Not available at stage "${S.stage}"`); };

app.get('/api/state', (req, res) => res.json({ ...S, legs: undefined, events: undefined, needsHuman: needsHuman(), services: SERVICES, stages: STAGES }));
app.get('/api/status', h(async (req, res) => res.json({ providers: providerStatus(), email: { mode: emailMode(), recipient: demoRecipient() } })));

app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  send('history', getHistory());
  const onEvent = (e) => send('agent', e), onState = () => send('state', {}), onClear = () => send('history', []);
  bus.on('event', onEvent); bus.on('state', onState); bus.on('cleared', onClear);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); bus.off('event', onEvent); bus.off('state', onState); bus.off('cleared', onClear); });
});

app.post('/api/reset', h((req, res) => {
  watcher?.stop(); watcher = null;
  S = fresh(); clearHistory(); save(); ok(res);
}));

// 1. Load RFP (sample or uploaded .xlsx as raw body) → requirements agent
app.post('/api/rfp', express.raw({ type: 'application/octet-stream', limit: '20mb' }), h((req, res) => {
  requireStage('upload');
  let path = SAMPLE, name = 'Sample RFP (mock data)';
  if (req.body?.length) {
    mkdirSync('out/uploads', { recursive: true });
    path = `out/uploads/${Date.now()}.xlsx`; writeFileSync(path, req.body);
    name = decodeURIComponent(req.get('x-filename') || 'uploaded.xlsx');
  }
  runStep('Reading RFP and extracting requirements', async () => {
    const { lanes, legs } = await loadWorkbook(path);
    const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const n = db.query('SELECT COUNT(*) n FROM proposals WHERE rfp_id LIKE ?', `${d}-%`)[0].n + 1;
    S.rfpId = `${d}-${String(n).padStart(3, '0')}`; S.source = name; S.legs = legs;
    log(ORCH, 'rfp', `RFP ${S.rfpId} opened from ${name}`);
    const r = await extractRequirements(lanes);
    S.lanes = r.lanes; S.reqSummary = r.summary; S.stage = 'requirements';
  });
  ok(res);
}));

// 2. Requirements: human confirms flagged lanes → routing agent
app.post('/api/requirements/:laneId', h((req, res) => {
  requireStage('requirements');
  const i = lane(req.params.laneId);
  S.lanes[i] = confirmRequirements(S.lanes[i], req.body.services ?? [], 'RFP team');
  save(); ok(res);
}));
app.post('/api/requirements-approve', h((req, res) => {
  requireStage('requirements');
  if (needsHuman().requirements) throw new Error('Confirm the flagged lanes first');
  runStep('Routing all lanes', async () => {
    log(ORCH, 'approved', 'RFP team approved requirements', 'success');
    const r = routeAll(S.lanes, S.legs);
    S.lanes = r.lanes; S.routeSummary = r.summary; S.stage = 'routing';
  });
  ok(res);
}));

// 3. Routing: human decisions → pricing request draft
app.post('/api/routing/:laneId', h((req, res) => {
  requireStage('routing');
  const i = lane(req.params.laneId);
  S.lanes[i] = decideLane(S.lanes[i], req.body, 'RFP team');
  save(); ok(res);
}));
app.post('/api/routing-bulk', h((req, res) => {
  requireStage('routing');
  const { status, action } = req.body;
  let n = 0;
  S.lanes = S.lanes.map((l) => (l.routing?.needsHuman && l.routing.status === status ? (n++, decideLane(l, { action }, 'RFP team (bulk)')) : l));
  log(ORCH, 'bulk', `RFP team applied "${action}" to ${n} ${status} lanes`, 'success');
  save(); ok(res);
}));
app.post('/api/routing-approve', h((req, res) => {
  requireStage('routing');
  if (needsHuman().routing) throw new Error('Decide all flagged lanes first');
  S.pricingDraft = draftPricingRequest(S.rfpId, S.lanes);
  S.stage = 'pricing-request'; save(); ok(res);
}));

// 4. Pricing: send request (human-approved) → mock reply → extraction → human approves prices
app.post('/api/pricing-send', h((req, res) => {
  requireStage('pricing-request');
  runStep('Pricing team loop', async () => {
    const draft = { ...S.pricingDraft, ...(req.body.text ? { text: req.body.text, html: undefined } : {}) };
    S.pricingRequest = await sendPricingRequest(draft, 'RFP team'); save();
    S.pricingReply = await mockPricingTeamReply(S.pricingRequest, S.lanes); save();
    const r = await extractPrices(S.pricingReply.text, S.lanes, S.pricingRequest.laneIds);
    S.prices = r.prices; S.priceSummary = r.summary; S.stage = 'pricing-review';
  });
  ok(res);
}));
app.post('/api/pricing-approve', h((req, res) => {
  requireStage('pricing-review');
  S.approvedPrices = approvePrices(S.prices, req.body.overrides ?? {}, 'RFP team');
  S.prices = S.approvedPrices; // flags cleared
  runStep('Composing proposal', async () => {
    S.quoteDraft = await composeQuote({ rfpId: S.rfpId, lanes: S.lanes, prices: S.approvedPrices });
    S.stage = 'proposal';
  });
  ok(res);
}));
app.get('/api/reference-price/:laneId', h((req, res) => res.json({ price: referencePrice(S.lanes[lane(req.params.laneId)]) })));

// 5. Proposal: human edits/approves → send → watch inbox
app.post('/api/proposal-send', h((req, res) => {
  requireStage('proposal');
  runStep('Sending proposal to customer', async () => {
    S.quote = await sendQuote(S.quoteDraft, { editedText: req.body.editedText, reviewer: 'RFP team' });
    db.saveProposal({ rfpId: S.rfpId, lanes: S.lanes, quote: S.quote, status: 'sent' });
    S.stage = 'awaiting'; save();
    startWatcher();
  });
  ok(res);
}));

// 6. Acceptance: inbox (automatic) or button (manual)
app.post('/api/inbox-check', h(async (req, res) => {
  requireStage('awaiting');
  const replies = await checkForReplies(S.rfpId, S.quote.sentAt);
  for (const r of replies) if (!S.inbox.replies.some((x) => x.key === r.key)) S.inbox.replies.push(pick(r));
  const acc = replies.find((r) => r.kind === 'accept');
  if (acc) { watcher?.stop(); watcher = null; await accept({ via: 'email', key: acc.key, note: `${acc.from}: ${acc.text.slice(0, 500)}` }); }
  else save();
  res.json({ found: replies.length, accepted: Boolean(acc) });
}));
app.post('/api/accept-manual', h(async (req, res) => {
  requireStage('awaiting');
  watcher?.stop(); watcher = null;
  await accept({ via: 'manual', reviewer: 'RFP team (button)' });
  ok(res);
}));

app.get('/api/db', h((req, res) => res.json({
  proposals: db.query('SELECT rfp_id, status, accepted_via, lanes_total, lanes_served, total_value_usd, sent_at, accepted_at, kickoff_start FROM proposals ORDER BY updated_at DESC LIMIT 20'),
  lanes: S.rfpId ? db.query('SELECT * FROM proposal_lanes WHERE rfp_id=? ORDER BY lane_id', S.rfpId) : [],
  events: S.rfpId ? db.query('SELECT COUNT(*) n FROM events WHERE rfp_id=?', S.rfpId)[0].n : 0,
})));

app.listen(PORT, () => {
  console.log(`\nRFP Agent running → http://localhost:${PORT}`);
  console.log(`AI: ${providerStatus().map((p) => `${p.name}=${p.status}`).join(', ')} | Email: ${emailMode()} → ${demoRecipient()}\n`);
  if (S.stage === 'awaiting') startWatcher();
});
