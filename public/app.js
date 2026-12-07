// RFP Agent UI: vanilla JS. Server state via /api/state, live agent events via SSE.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = (n) => (n == null ? '—' : '$' + Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 }));
const usd0 = (n) => '$' + Math.round(n).toLocaleString('en-US');
const time = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour12: false });

let S = null;           // server state
let events = [];        // agent events
let lastPanelKey = '';
const ui = {            // local UI state (survives re-renders)
  reqFilter: 'flagged', reqEdits: {}, routeFilter: 'needs', priceInputs: {},
  pricingText: null, proposalTab: 'preview', proposalText: null, feedFilter: 'all', dbSnap: null,
};

// ---------- API ----------
async function api(path, body, opts = {}) {
  const res = await fetch(path, { method: body !== undefined || opts.method === 'POST' ? 'POST' : 'GET',
    headers: opts.raw ? { 'Content-Type': 'application/octet-stream', 'x-filename': encodeURIComponent(opts.filename || '') } : { 'Content-Type': 'application/json' },
    body: opts.raw ? body : body !== undefined ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || res.statusText);
  return j;
}
async function act(path, body, opts) {
  try { await api(path, body ?? {}, { method: 'POST', ...opts }); await refresh(); }
  catch (e) { toast(e.message, true); }
}
function toast(msg, err = false) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : '');
  clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.add('hidden'), 4000);
}

async function refresh() {
  S = await api('/api/state');
  render();
}
async function refreshStatus() {
  try {
    const st = await api('/api/status');
    $('#status').innerHTML = st.providers.map((p) =>
      `<span class="pill ${p.status === 'up' ? 'up' : p.status === 'not configured' ? 'off' : 'down'}" title="${esc(p.status)}"><span class="dot"></span>${esc(p.name)}${p.status === 'up' ? '' : ': ' + esc(p.status)}</span>`).join('')
      + `<span class="pill ${st.email.mode === 'dry-run' ? 'warn' : 'up'}" title="All email goes to ${esc(st.email.recipient)}"><span class="dot"></span>Email: ${esc(st.email.mode)}</span>`;
  } catch {}
}

// ---------- Live events (SSE) ----------
function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('history', (m) => { events = JSON.parse(m.data); renderFeed(); renderAgents(); });
  es.addEventListener('agent', (m) => {
    const e = JSON.parse(m.data); events.push(e);
    renderFeed(e); renderAgents();
    if (/^(LLM|Claude|Gemini)/.test(e.agent) || ['retry', 'fallback', 'fail', 'skip', 'down'].includes(e.action)) refreshStatus();
  });
  let t;
  es.addEventListener('state', () => { clearTimeout(t); t = setTimeout(refresh, 120); });
  es.onerror = () => { es.close(); setTimeout(connect, 2000); };
}

// ---------- Orchestration panel ----------
const AGENTS = [
  ['DataLoader', 'Reads the RFP workbook'],
  ['RequirementsAgent', 'Reads shipper emails (AI + rules)'],
  ['RoutingAgent', 'Finds routes through the network'],
  ['PricingAgent', 'Pricing request + price extraction'],
  ['PricingTeam(mock)', 'Simulated Pricing team (AI)'],
  ['QuoteAgent', 'Writes the proposal'],
  ['Mailer', 'Sends email (locked to demo inbox)'],
  ['InboxWatcher', 'Watches for the customer reply'],
  ['KickoffAgent', 'Kickoff invite + DB log'],
  ['Database', 'SQLite proposal log'],
];
const AGENT_COLOR = { DataLoader: '#93c5fd', RequirementsAgent: '#c4b5fd', RoutingAgent: '#67e8f9', PricingAgent: '#fcd34d', 'PricingTeam(mock)': '#fdba74',
  QuoteAgent: '#86efac', Mailer: '#f9a8d4', InboxWatcher: '#a5b4fc', KickoffAgent: '#6ee7b7', Database: '#cbd5e1', Orchestrator: '#e2e8f0' };

const HUMAN_DONE = new Set(['approved', 'confirmed', 'decided', 'override', 'bulk', 'accepted', 'complete', 'accept']);
function renderAgents() {
  const last = {}, lastIdx = {};
  let lastHumanAction = -1;
  events.forEach((e, i) => { last[e.agent] = e; lastIdx[e.agent] = i; if (HUMAN_DONE.has(e.action) && e.level === 'success') lastHumanAction = i; });
  const now = Date.now();
  $('#agents').innerHTML = AGENTS.map(([name, desc]) => {
    const e = last[name];
    let cls = '', label = 'idle';
    if (e) {
      const recent = now - new Date(e.ts).getTime() < 4000;
      if (e.level === 'human' && lastIdx[name] > lastHumanAction) { cls = 'human'; label = 'needs you'; }
      else if (e.level === 'human') { cls = 'success'; label = 'done'; }
      else if (e.level === 'error') { cls = 'error'; label = 'error'; }
      else if (e.level === 'warn') { cls = 'warn'; label = e.action; }
      else if (e.level === 'success') { cls = 'success'; label = 'done'; }
      else { cls = recent || S?.busy ? 'working' : 'success'; label = recent || S?.busy ? 'working' : 'done'; }
    }
    return `<div class="agent ${cls}" title="${esc(desc)}${e ? '\nLast: ' + esc(e.detail) : ''}"><span class="ad"></span><span class="an">${esc(name.replace('(mock)', ' (mock)'))}</span><span class="as">${esc(label)}</span></div>`;
  }).join('');
}
setInterval(renderAgents, 2000);

function feedRow(e, isNew) {
  const color = AGENT_COLOR[e.agent] || (/(Claude|Gemini|LLM)/.test(e.agent) ? '#c4b5fd' : '#e2e8f0');
  return `<li class="${e.level}${isNew ? ' new' : ''}"><span class="t">${time(e.ts)}</span><span><span class="ag" style="color:${color}">${esc(e.agent)}</span><span class="ac">${esc(e.action)}</span></span><span class="d">${esc(e.detail)}</span></li>`;
}
const feedMatch = (e) => ui.feedFilter === 'all' || (ui.feedFilter === 'human' && e.level === 'human')
  || (ui.feedFilter === 'issues' && (['warn', 'error'].includes(e.level) || ['retry', 'fallback', 'skip', 'down', 'no-ai'].includes(e.action)));
function renderFeed(newEvent) {
  const feed = $('#feed');
  if (newEvent) {
    if (!feedMatch(newEvent)) return;
    feed.querySelector('.empty')?.remove();
    feed.insertAdjacentHTML('afterbegin', feedRow(newEvent, true));
    return;
  }
  const list = events.filter(feedMatch).slice().reverse();
  feed.innerHTML = list.length ? list.map((e) => feedRow(e)).join('') : '<span class="empty">No agent activity yet. Start an RFP.</span>';
}
$('#feed-filters').addEventListener('click', (ev) => {
  const b = ev.target.closest('button'); if (!b) return;
  ui.feedFilter = b.dataset.filter;
  document.querySelectorAll('#feed-filters button').forEach((x) => x.classList.toggle('on', x === b));
  renderFeed();
});

// ---------- Main render ----------
const STEPS = [
  { key: 'upload', label: 'Upload RFP', stages: ['upload'] },
  { key: 'requirements', label: 'Requirements', stages: ['requirements'], human: 'requirements' },
  { key: 'routing', label: 'Routing', stages: ['routing'], human: 'routing' },
  { key: 'pricing', label: 'Pricing', stages: ['pricing-request', 'pricing-review'], human: 'pricing' },
  { key: 'proposal', label: 'Proposal', stages: ['proposal'] },
  { key: 'acceptance', label: 'Acceptance', stages: ['awaiting', 'accepted'] },
];

function render() {
  const cur = STEPS.findIndex((s) => s.stages.includes(S.stage));
  $('#stepper').innerHTML = STEPS.map((s, i) => {
    const n = s.human ? S.needsHuman[s.human] : 0;
    const cls = i < cur || S.stage === 'accepted' ? 'done' : i === cur ? 'current' : '';
    return `<div class="step ${cls}"><div class="n">Step ${i + 1}</div><div class="l">${i < cur || S.stage === 'accepted' ? '✓ ' : ''}${s.label}</div>${i === cur && n ? `<span class="badge b-human badge-h">👤 ${n}</span>` : ''}</div>`;
  }).join('');
  $('#rfp-meta').innerHTML = S.rfpId ? `RFP <b>${esc(S.rfpId)}</b> · ${esc(S.source)} · ${S.lanes.length ? S.lanes.length + ' lanes' : 'loading…'}` : '';
  $('#busy').classList.toggle('hidden', !S.busy);
  $('#busy').innerHTML = S.busy ? `<span class="spin"></span>${esc(S.busy)}… <span style="font-weight:400">watch the agent panel →</span>` : '';
  $('#error').classList.toggle('hidden', !S.error);
  $('#error').textContent = S.error ? `Last step failed: ${S.error}` : '';

  const key = JSON.stringify([S.stage, S.busy, S.error, S.needsHuman, S.version, S.inbox?.lastCheck, S.inbox?.replies?.length, ui.reqFilter, ui.routeFilter, ui.proposalTab]);
  if (key === lastPanelKey) return;
  lastPanelKey = key;
  const panel = { upload: pUpload, requirements: pRequirements, routing: pRouting, 'pricing-request': pPricingRequest, 'pricing-review': pPricingReview, proposal: pProposal, awaiting: pAwaiting, accepted: pAccepted }[S.stage];
  $('#panel').innerHTML = panel();
  renderAgents();
}
const rerender = () => { lastPanelKey = ''; render(); };
const humanBox = (html) => `<div class="human"><b class="tag">👤 Your call · </b>${html}</div>`;
const dis = () => (S.busy ? 'disabled' : '');

// ---------- 1. Upload ----------
function pUpload() {
  return `<div class="card">
    <h2>Start a new RFP</h2>
    <p class="lead">Load a shipper RFP workbook (lanes + shipper email in one sheet, our transit table in another). The agents will read the requirements, route every lane, get prices from the Pricing team and draft the proposal. You approve each step.</p>
    <div class="actions">
      <button class="btn primary" data-act="sample" ${dis()}>Use sample RFP (100 lanes)</button>
      <label class="btn">Upload .xlsx…<input type="file" accept=".xlsx" id="file" hidden></label>
    </div>
  </div>
  <div class="card"><h3>How it works</h3>
    <ol class="lead" style="margin:0;padding-left:18px">
      <li><b>Requirements</b>: AI reads each shipper email; keyword rules double-check it. Disagreements come to you.</li>
      <li><b>Routing</b>: finds the fastest route where <i>every</i> leg offers the requested services. Trade-offs come to you.</li>
      <li><b>Pricing</b>: emails the Pricing team, reads their free-text reply, flags gaps for you.</li>
      <li><b>Proposal</b>: data-driven quote table (AI never writes a number), you edit and send.</li>
      <li><b>Acceptance</b>: watches the inbox for "ACCEPT", sends a kickoff invite, logs everything in SQLite.</li>
    </ol>
  </div>`;
}

// ---------- 2. Requirements ----------
function pRequirements() {
  const s = S.reqSummary, flagged = S.lanes.filter((l) => l.needsReview);
  const rows = (ui.reqFilter === 'flagged' && flagged.length ? flagged : S.lanes);
  return `
  ${flagged.length ? humanBox(`<b>${flagged.length}</b> lane(s) where the AI and the keyword rules disagree, or the AI flagged something unclear. Tick the right services and confirm each one.`)
    : s.aiUnavailable ? '' : `<div class="note" style="margin-bottom:14px">✓ AI and rules agree on every lane. Review if you like, then approve.</div>`}
  ${s.aiUnavailable ? `<div class="human"><b class="tag">⚠ AI unavailable</b>: keyword rules were used for ${s.rulesOnly} lanes. Spot-check before approving.</div>` : ''}
  <div class="kpis">
    <div class="kpi"><div class="v">${s.total}</div><div class="k">Lanes in RFP</div></div>
    <div class="kpi ok"><div class="v">${S.lanes.length - flagged.length}</div><div class="k">Auto-accepted</div></div>
    <div class="kpi warn"><div class="v">${flagged.length}</div><div class="k">Need you</div></div>
    <div class="kpi"><div class="v" style="font-size:16px;padding-top:4px">${esc(s.providersUsed.join(' + ') || 'Rules only')}</div><div class="k">Read by</div></div>
  </div>
  <div class="actions" style="margin-bottom:8px">
    <div class="tabs" style="margin:0"><button data-act="reqf" data-v="flagged" class="${ui.reqFilter === 'flagged' ? 'on' : ''}">Needs review (${flagged.length})</button><button data-act="reqf" data-v="all" class="${ui.reqFilter === 'all' ? 'on' : ''}">All lanes</button></div>
  </div>
  <div class="tbl-wrap"><table>
    <tr><th>Lane</th><th>O→D</th><th class="r">Tons</th><th class="r">Max days</th><th>Shipper message</th><th>Special requirements</th><th>Source</th></tr>
    ${rows.map((l) => `<tr class="${l.needsReview ? 'flag' : l.reqSource === 'human' ? 'decided' : ''}">
      <td class="mono">${l.laneId}</td><td class="nowrap">${l.origin}→${l.destination}</td><td class="r">${l.tons}</td><td class="r">${l.maxTransitDays}</td>
      <td class="msg">${esc(l.email)}</td>
      <td>${l.needsReview ? reqEditor(l) : (l.requirements.map((r) => `<span class="chip">${esc(r)}</span>`).join('') || '<span class="chip">General cargo</span>')}</td>
      <td><span class="badge b-src">${esc(l.reqSource)}</span></td></tr>`).join('')}
  </table></div>
  <div class="footer-bar">${flagged.length ? `<span class="why">Confirm ${flagged.length} flagged lane(s) to continue</span>` : ''}
    <button class="btn primary" data-act="req-approve" ${flagged.length || S.busy ? 'disabled' : ''}>Approve requirements → Route lanes</button></div>`;
}
function reqEditor(l) {
  const cur = ui.reqEdits[l.laneId] ?? l.requirements;
  return `<div class="reason">${esc(l.reviewReason)}</div>
    <div class="svc-edit">${S.services.map((s) => `<label><input type="checkbox" data-req="${l.laneId}" value="${esc(s)}" ${cur.includes(s) ? 'checked' : ''}>${esc(s)}</label>`).join('')}</div>
    <button class="btn sm amber" style="margin-top:6px" data-act="req-confirm" data-lane="${l.laneId}">Confirm</button>`;
}

// ---------- 3. Routing ----------
const ST_LABEL = { OK: 'OK', TRADE_OFF: 'Trade-off', LATE: 'Late', UNREACHABLE: 'Unreachable' };
function pRouting() {
  const s = S.routeSummary, pending = S.lanes.filter((l) => l.routing.needsHuman);
  const cnt = (st) => pending.filter((l) => l.routing.status === st).length;
  const f = ui.routeFilter;
  const rows = S.lanes.filter((l) => f === 'all' || (f === 'needs' ? l.routing.needsHuman : l.routing.status === f));
  const kpi = (v, label, cls, filter) => `<button class="kpi ${cls} ${f === filter ? 'on' : ''}" data-act="routef" data-v="${filter}"><div class="v">${v}</div><div class="k">${label}</div></button>`;
  return `
  ${pending.length ? humanBox(`<b>${pending.length}</b> lane(s) can't be fully served as requested. Choose per lane, or use the bulk buttons. <i>Trade-off</i> = on time but a service is missing on some leg · <i>Late</i> = no route meets the deadline · <i>Unreachable</i> = no route in our network.`)
    : `<div class="note" style="margin-bottom:14px">✓ All routing decisions made.</div>`}
  <div class="kpis">
    ${kpi(s.okDirect + s.okConnecting, `OK (${s.okDirect} direct, ${s.okConnecting} connecting)`, 'ok', 'OK')}
    ${kpi(s.tradeOff, 'Trade-off', 'warn', 'TRADE_OFF')}
    ${kpi(s.late, 'Late', 'warn', 'LATE')}
    ${kpi(s.unreachable, 'Unreachable', 'bad', 'UNREACHABLE')}
    ${kpi(pending.length, '👤 Waiting for you', 'warn', 'needs')}
    ${kpi(S.lanes.length, 'All lanes', '', 'all')}
  </div>
  ${pending.length ? `<div class="actions" style="margin-bottom:10px">
    <span class="tag-human">Bulk:</span>
    <button class="btn sm" data-act="bulk" data-st="TRADE_OFF" data-a="accept" ${cnt('TRADE_OFF') ? '' : 'disabled'}>Accept all trade-offs (${cnt('TRADE_OFF')})</button>
    <button class="btn sm" data-act="bulk" data-st="LATE" data-a="accept" ${cnt('LATE') ? '' : 'disabled'}>Accept all late with best route (${cnt('LATE')})</button>
    <button class="btn sm danger" data-act="bulk" data-st="UNREACHABLE" data-a="decline" ${cnt('UNREACHABLE') ? '' : 'disabled'}>Decline all unreachable (${cnt('UNREACHABLE')})</button>
  </div>` : ''}
  <div class="tbl-wrap"><table>
    <tr><th>Lane</th><th>O→D</th><th>Route</th><th class="r">Days / max</th><th>Services</th><th>Status</th><th>Decision</th></tr>
    ${rows.map(routeRow).join('') || '<tr><td colspan="7" class="lead">No lanes in this view.</td></tr>'}
  </table></div>
  <div class="footer-bar">${pending.length ? `<span class="why">Decide ${pending.length} lane(s) to continue</span>` : ''}
    <button class="btn primary" data-act="route-approve" ${pending.length || S.busy ? 'disabled' : ''}>Approve routing → Draft pricing request</button></div>`;
}
function routeRow(l) {
  const r = l.routing, rt = r.route;
  const svc = rt ? rt.covered.map((s) => `<span class="chip yes">${esc(s)}</span>`).join('') + rt.missing.map((m) => `<span class="chip no" title="missing on ${esc(m.missingOn.join(', '))}">${esc(m.service)}</span>`).join('') || '<span class="chip">General</span>' : '—';
  let decision;
  if (r.needsHuman) {
    decision = `<div class="reason">${esc(r.humanReason)}</div><div class="actions" style="margin-top:6px">
      ${rt ? `<button class="btn sm amber" data-act="route" data-lane="${l.laneId}" data-a="accept">Accept suggested</button>` : ''}
      ${r.alternatives.map((a, i) => `<button class="btn sm" data-act="route" data-lane="${l.laneId}" data-a="alternative" data-i="${i}" title="${esc(a.note || '')}">Use ${esc(a.airports.join('→'))} (${a.totalDays}d${a.missing.length ? ', −' + a.missing.length + ' svc' : ''})</button>`).join('')}
      <button class="btn sm danger" data-act="route" data-lane="${l.laneId}" data-a="decline">Decline lane</button></div>`;
  } else if (r.decision) {
    decision = `<span class="chip yes">✓ ${esc(r.decision.action)}</span> <span class="lead" style="font-size:12px">${esc(r.decision.reviewer)}</span>`;
  } else decision = '<span class="lead" style="font-size:12px">auto</span>';
  return `<tr class="${r.needsHuman ? 'flag' : r.decision ? 'decided' : ''}">
    <td class="mono">${l.laneId}</td><td class="nowrap">${l.origin}→${l.destination}</td>
    <td class="route">${rt ? esc(rt.airports.join(' → ')) : '<span class="over">no route</span>'}</td>
    <td class="r nowrap">${rt ? `<span class="${rt.totalDays > l.maxTransitDays ? 'over' : ''}">${rt.totalDays}</span>` : '—'} / ${l.maxTransitDays}</td>
    <td>${svc}</td><td><span class="badge b-${r.status}">${ST_LABEL[r.status]}</span></td><td style="min-width:260px">${decision}</td></tr>`;
}

// ---------- 4. Pricing ----------
function pPricingRequest() {
  const d = S.pricingDraft;
  if (ui.pricingText == null) ui.pricingText = d.text;
  return `${humanBox(`Review the request to the <b>Pricing team</b> (${d.laneIds.length} lanes). Edit if needed, then send. It goes to the demo inbox with subject <code>[TO: Pricing Team]</code>; the Pricing team's reply is simulated by AI.`)}
  <div class="card"><h3>${esc(d.subject)}</h3>
    <textarea class="email" id="pricing-text" style="min-height:420px">${esc(ui.pricingText)}</textarea></div>
  <div class="footer-bar"><button class="btn" data-act="pricing-reset">Reset text</button>
    <button class="btn primary" data-act="pricing-send" ${dis()}>Approve &amp; send to Pricing team</button></div>`;
}
function pPricingReview() {
  const ps = S.prices, flagged = ps.filter((p) => p.needsReview), byId = Object.fromEntries(S.lanes.map((l) => [l.laneId, l]));
  const missing = flagged.filter((p) => p.pricePerTon == null && !(Number(ui.priceInputs[p.laneId]) > 0));
  const rows = [...flagged, ...ps.filter((p) => !p.needsReview)];
  return `${flagged.length ? humanBox(`<b>${flagged.length}</b> price(s) need you: missing in the Pricing reply, AI and parser disagree, or outside the expected range. Enter or confirm a price per ton, then approve.`)
    : `<div class="note" style="margin-bottom:14px">✓ All ${ps.length} prices extracted cleanly and cross-checked.</div>`}
  <div class="kpis">
    <div class="kpi"><div class="v">${ps.length}</div><div class="k">Lanes priced</div></div>
    <div class="kpi ok"><div class="v">${S.priceSummary.clean}</div><div class="k">Clean (cross-checked)</div></div>
    <div class="kpi warn"><div class="v">${flagged.length}</div><div class="k">Need you</div></div>
    <div class="kpi"><div class="v" style="font-size:16px;padding-top:4px">${esc(S.pricingReply.source)}</div><div class="k">Reply written by</div></div>
  </div>
  <div class="cols">
    <div class="card" style="margin:0"><h3>Pricing team reply <span class="badge b-src">mock</span></h3><pre class="email">${esc(S.pricingReply.text)}</pre></div>
    <div class="card" style="margin:0"><h3>Extracted prices</h3>
      <div class="tbl-wrap" style="max-height:56vh"><table>
        <tr><th>Lane</th><th>O→D</th><th class="r">USD / ton</th><th>Check</th></tr>
        ${rows.map((p) => { const l = byId[p.laneId]; return `<tr class="${p.needsReview ? 'flag' : ''}">
          <td class="mono">${p.laneId}</td><td class="nowrap">${l.origin}→${l.destination}</td>
          <td class="r">${p.needsReview ? `<input class="price-in" data-price="${p.laneId}" type="number" min="1" step="5" placeholder="${p.pricePerTon ?? 'enter'}" value="${esc(ui.priceInputs[p.laneId] ?? '')}">` : usd(p.pricePerTon)}</td>
          <td>${p.needsReview ? `<div class="reason">${esc(p.issues.join('; '))}</div><button class="btn sm" data-act="ref-price" data-lane="${p.laneId}">Use reference price</button>` : `<span class="chip yes">✓ ${esc(p.source)}</span>`}</td></tr>`; }).join('')}
      </table></div></div>
  </div>
  <div class="footer-bar">${missing.length ? `<span class="why">Enter a price for ${missing.map((p) => p.laneId).join(', ')}</span>` : ''}
    <button class="btn primary" data-act="price-approve" ${missing.length || S.busy ? 'disabled' : ''}>Approve prices → Draft proposal</button></div>`;
}

// ---------- 5. Proposal ----------
function pProposal() {
  const q = S.quoteDraft, s = q.stats;
  if (ui.proposalText == null) ui.proposalText = q.text;
  const edited = ui.proposalText !== q.text;
  return `${humanBox(`Review the proposal to <b>${esc(q.contact)}</b>. Routes, services and prices come straight from the approved data; the AI wrote only the opening note. Edit if you need to, then send.`)}
  ${q.issues.length ? `<div class="error-banner">Blocked: ${esc(q.issues.join('; '))}</div>` : ''}
  <div class="kpis">
    <div class="kpi ok"><div class="v">${s.allServices}</div><div class="k">All services, on time</div></div>
    <div class="kpi warn"><div class="v">${s.partialServices}</div><div class="k">On time, service missing</div></div>
    <div class="kpi warn"><div class="v">${s.overDeadline}</div><div class="k">Over max transit</div></div>
    <div class="kpi bad"><div class="v">${s.notServed}</div><div class="k">Cannot serve</div></div>
    <div class="kpi"><div class="v">${usd0(s.totalValue)}</div><div class="k">Est. total value</div></div>
  </div>
  <div class="card"><h3>${esc(q.subject)}</h3>
    <div class="tabs"><button data-act="ptab" data-v="preview" class="${ui.proposalTab === 'preview' ? 'on' : ''}">Preview</button><button data-act="ptab" data-v="edit" class="${ui.proposalTab === 'edit' ? 'on' : ''}">Edit text${edited ? ' •' : ''}</button></div>
    ${ui.proposalTab === 'preview'
      ? (edited ? `<pre class="email">${esc(ui.proposalText)}</pre>` : `<iframe class="preview" sandbox="" srcdoc="${esc(q.html)}"></iframe>`)
      : `<textarea class="email" id="proposal-text" style="min-height:60vh">${esc(ui.proposalText)}</textarea>`}
    ${edited ? '<div class="note" style="margin-top:8px">You edited the text: the plain-text version you wrote will be sent (no HTML table).</div>' : ''}
  </div>
  <div class="footer-bar">${edited ? '<button class="btn" data-act="proposal-reset">Discard edits</button>' : ''}
    <button class="btn go" data-act="proposal-send" ${q.issues.length || S.busy ? 'disabled' : ''}>Send proposal to customer</button></div>`;
}

// ---------- 6. Acceptance ----------
function pAwaiting() {
  const ib = S.inbox;
  return `<div class="card"><div class="waiting"><span class="pulse"></span><div>
    <h2>Waiting for the customer</h2>
    <p class="lead" style="margin:0">Proposal sent ${time(S.quote.sentAt)} · ${S.quote.sent.status} to the demo inbox. ${ib.watching ? `Inbox watcher is checking automatically${ib.lastCheck ? ` (last check ${time(ib.lastCheck)})` : ''}.` : 'Inbox watcher is not running (no email configured, or stopped).'}</p></div></div></div>
  ${humanBox(`<b>Demo:</b> in Gmail open <code>[TO: Customer] Proposal for RFP ${esc(S.rfpId)}</code> → Reply → type <b>ACCEPT</b> → Send. Or, if the customer confirmed by phone, use the button.`)}
  <div class="actions"><button class="btn" data-act="inbox-check" ${dis()}>Check inbox now</button>
    <button class="btn amber" data-act="accept-manual" ${dis()}>Customer accepted (manual)</button></div>
  ${ib.replies.length ? `<div class="card" style="margin-top:14px"><h3>Replies received</h3>${ib.replies.map((r) => `<div class="${r.kind === 'accept' ? 'note' : 'human'}" style="margin-bottom:8px">
    <b>${esc(r.kind.toUpperCase())}</b> · ${esc(r.from)} · ${r.date ? time(r.date) : ''}<br>"${esc(r.text.slice(0, 300))}"${r.kind !== 'accept' ? '<br><b class="tag">👤 A person should reply to this.</b>' : ''}</div>`).join('')}</div>` : ''}`;
}
function pAccepted() {
  const a = S.acceptance;
  if (!ui.dbSnap) api('/api/db').then((d) => { ui.dbSnap = d; rerender(); });
  const d = ui.dbSnap;
  return `<div class="card success"><h2>✓ Proposal accepted</h2>
    <dl class="kv" style="margin-top:10px">
      <dt>RFP</dt><dd>${esc(S.rfpId)}</dd>
      <dt>Accepted via</dt><dd>${a.via === 'email' ? 'Customer email reply' : 'Manual (RFP team button)'} at ${time(a.at)}</dd>
      ${a.note ? `<dt>Customer said</dt><dd style="font-weight:400">${esc(a.note.slice(0, 200))}</dd>` : ''}
      <dt>Kickoff meeting</dt><dd>${esc(a.kickoff.when)} · invite ${esc(a.inviteStatus)}</dd>
      <dt>Logged to database</dt><dd>db/rfp.sqlite → proposals, proposal_lanes, events</dd>
    </dl></div>
  ${d ? `<div class="card"><h3>Database: proposals</h3><div class="tbl-wrap"><table>
      <tr><th>RFP</th><th>Status</th><th>Via</th><th class="r">Lanes</th><th class="r">Served</th><th class="r">Value</th><th>Kickoff (UTC)</th></tr>
      ${d.proposals.map((p) => `<tr><td class="mono">${esc(p.rfp_id)}</td><td>${esc(p.status)}</td><td>${esc(p.accepted_via ?? '')}</td><td class="r">${p.lanes_total}</td><td class="r">${p.lanes_served}</td><td class="r">${usd0(p.total_value_usd)}</td><td class="mono">${esc((p.kickoff_start ?? '').slice(0, 16))}</td></tr>`).join('')}
    </table></div>
    <h3 style="margin-top:14px">Database: proposal_lanes (${d.lanes.length} rows) · events (${d.events} rows)</h3>
    <div class="tbl-wrap" style="max-height:40vh"><table>
      <tr><th>Lane</th><th>O→D</th><th>Status</th><th>Route</th><th>Not fulfilled</th><th class="r">USD/t</th><th class="r">Est. total</th></tr>
      ${d.lanes.map((l) => `<tr><td class="mono">${l.lane_id}</td><td>${l.origin}→${l.destination}</td><td><span class="badge b-${l.routing_status}">${ST_LABEL[l.routing_status] ?? ''}</span></td><td class="route">${esc(l.route ?? '—')}</td><td>${JSON.parse(l.services_not_fulfilled || '[]').map((s) => `<span class="chip no">${esc(s)}</span>`).join('')}</td><td class="r">${usd(l.price_per_ton_usd)}</td><td class="r">${usd(l.est_total_usd)}</td></tr>`).join('')}
    </table></div></div>` : '<div class="card lead">Loading database…</div>'}
  <div class="actions"><button class="btn" data-act="reset">Start a new RFP</button></div>`;
}

// ---------- Events ----------
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-act]'); if (!b || b.disabled) return;
  const a = b.dataset.act, lane = b.dataset.lane;
  switch (a) {
    case 'sample': return act('/api/rfp');
    case 'reqf': ui.reqFilter = b.dataset.v; return rerender();
    case 'req-confirm': {
      const services = [...document.querySelectorAll(`input[data-req="${lane}"]:checked`)].map((x) => x.value);
      delete ui.reqEdits[lane]; return act(`/api/requirements/${lane}`, { services });
    }
    case 'req-approve': ui.routeFilter = 'needs'; return act('/api/requirements-approve');
    case 'routef': ui.routeFilter = b.dataset.v; return rerender();
    case 'route': return act(`/api/routing/${lane}`, { action: b.dataset.a, ...(b.dataset.i ? { index: Number(b.dataset.i) } : {}) });
    case 'bulk': return act('/api/routing-bulk', { status: b.dataset.st, action: b.dataset.a });
    case 'route-approve': ui.pricingText = null; return act('/api/routing-approve');
    case 'pricing-reset': ui.pricingText = S.pricingDraft.text; return rerender();
    case 'pricing-send': return act('/api/pricing-send', ui.pricingText !== S.pricingDraft.text ? { text: ui.pricingText } : {});
    case 'ref-price': { const { price } = await api(`/api/reference-price/${lane}`); ui.priceInputs[lane] = price; return rerender(); }
    case 'price-approve': {
      const overrides = Object.fromEntries(Object.entries(ui.priceInputs).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)]));
      ui.proposalText = null; return act('/api/pricing-approve', { overrides });
    }
    case 'ptab': ui.proposalTab = b.dataset.v; return rerender();
    case 'proposal-reset': ui.proposalText = S.quoteDraft.text; return rerender();
    case 'proposal-send': return act('/api/proposal-send', ui.proposalText !== S.quoteDraft.text ? { editedText: ui.proposalText } : {});
    case 'inbox-check': try { const r = await api('/api/inbox-check', {}); toast(r.accepted ? 'ACCEPT found' : `${r.found} reply(ies), no ACCEPT yet`); await refresh(); } catch (e) { toast(e.message, true); } return;
    case 'accept-manual': return act('/api/accept-manual');
    case 'reset':
      if (!confirm('Start a new RFP? The current one stays in the database.')) return;
      Object.assign(ui, { reqEdits: {}, priceInputs: {}, pricingText: null, proposalText: null, dbSnap: null, reqFilter: 'flagged', routeFilter: 'needs', proposalTab: 'preview' });
      return act('/api/reset');
  }
});
document.addEventListener('input', (ev) => {
  const t = ev.target;
  if (t.id === 'pricing-text') ui.pricingText = t.value;
  if (t.id === 'proposal-text') ui.proposalText = t.value;
  if (t.dataset.price) { ui.priceInputs[t.dataset.price] = t.value; const btn = $('[data-act="price-approve"]');
    const missing = S.prices.filter((p) => p.needsReview && p.pricePerTon == null && !(Number(ui.priceInputs[p.laneId]) > 0));
    if (btn) btn.disabled = missing.length > 0 || !!S.busy; const why = $('.footer-bar .why'); if (why) why.textContent = missing.length ? `Enter a price for ${missing.map((p) => p.laneId).join(', ')}` : ''; }
  if (t.dataset.req) ui.reqEdits[t.dataset.req] = [...document.querySelectorAll(`input[data-req="${t.dataset.req}"]:checked`)].map((x) => x.value);
});
document.addEventListener('change', async (ev) => {
  if (ev.target.id !== 'file') return;
  const f = ev.target.files[0]; if (!f) return;
  await act('/api/rfp', await f.arrayBuffer(), { raw: true, filename: f.name });
});

// ---------- Boot ----------
connect();
refresh();
refreshStatus();
setInterval(refreshStatus, 20000);
