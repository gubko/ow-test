// SQLite log of proposals (Node 22 built-in node:sqlite: nothing to install).
// Tables: proposals, proposal_lanes, events, processed_messages.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { log } from '../events.js';

const AGENT = 'Database';
let db;

function openDb(path = process.env.DB_PATH || 'db/rfp.sqlite') {
  if (db) return db;
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS proposals (
      rfp_id            TEXT PRIMARY KEY,
      customer_contact  TEXT,
      status            TEXT NOT NULL CHECK (status IN ('draft','sent','accepted','declined')),
      subject           TEXT,
      proposal_text     TEXT,
      lanes_total       INTEGER,
      lanes_served      INTEGER,
      total_value_usd   REAL,
      sent_at           TEXT,
      accepted_at       TEXT,
      accepted_via      TEXT,      -- 'email' | 'manual'
      acceptance_note   TEXT,      -- customer's reply text, or who clicked
      kickoff_start     TEXT,      -- ISO UTC
      kickoff_end       TEXT,
      kickoff_uid       TEXT,
      updated_at        TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS proposal_lanes (
      rfp_id                  TEXT NOT NULL REFERENCES proposals(rfp_id),
      lane_id                 TEXT NOT NULL,
      origin                  TEXT NOT NULL,
      destination             TEXT NOT NULL,
      tons                    REAL,
      max_transit_days        INTEGER,
      served                  INTEGER NOT NULL,
      routing_status          TEXT,
      route                   TEXT,
      transit_days            INTEGER,
      services_requested      TEXT,  -- JSON array
      services_fulfilled      TEXT,  -- JSON array
      services_not_fulfilled  TEXT,  -- JSON array
      price_per_ton_usd       REAL,
      est_total_usd           REAL,
      PRIMARY KEY (rfp_id, lane_id)
    );
    CREATE TABLE IF NOT EXISTS events (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      rfp_id  TEXT,
      ts      TEXT NOT NULL,
      agent   TEXT,
      action  TEXT,
      level   TEXT,
      detail  TEXT
    );
    CREATE TABLE IF NOT EXISTS processed_messages (
      message_key TEXT PRIMARY KEY,
      rfp_id      TEXT,
      ts          TEXT NOT NULL
    );
  `);
  return db;
}

const tx = (fn) => { const d = openDb(); d.exec('BEGIN'); try { const r = fn(d); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; } };

/** Insert or update the proposal and all its lanes (idempotent). */
export function saveProposal({ rfpId, lanes, quote, status = 'sent' }) {
  const now = new Date().toISOString();
  tx((d) => {
    d.prepare(`INSERT INTO proposals (rfp_id, customer_contact, status, subject, proposal_text, lanes_total, lanes_served, total_value_usd, sent_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(rfp_id) DO UPDATE SET customer_contact=excluded.customer_contact, subject=excluded.subject, proposal_text=excluded.proposal_text,
        lanes_total=excluded.lanes_total, lanes_served=excluded.lanes_served, total_value_usd=excluded.total_value_usd,
        sent_at=COALESCE(proposals.sent_at, excluded.sent_at), updated_at=excluded.updated_at,
        status=CASE WHEN proposals.status IN ('accepted','declined') THEN proposals.status ELSE excluded.status END`)
      .run(rfpId, quote.contact, status, quote.sent?.subject ?? quote.subject, quote.sent?.text ?? quote.text,
        quote.stats.total, quote.stats.served, quote.stats.totalValue, quote.sentAt ?? null, now);

    const byId = new Map(lanes.map((l) => [l.laneId, l]));
    const ins = d.prepare(`INSERT OR REPLACE INTO proposal_lanes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const q of quote.lines) {
      const l = byId.get(q.laneId);
      ins.run(rfpId, q.laneId, l.origin, l.destination, l.tons, l.maxTransitDays, q.served ? 1 : 0, l.routing?.status ?? null,
        q.route ?? null, q.transitDays ?? null, JSON.stringify(l.requirements ?? []), JSON.stringify(q.fulfilled ?? []),
        JSON.stringify(q.notFulfilled ?? []), q.pricePerTon ?? null, q.total ?? null);
    }
  });
  log(AGENT, 'saved', `Proposal ${rfpId} (${status}) with ${quote.lines.length} lanes`, 'success');
}

export function markAccepted(rfpId, { via, note, kickoff }) {
  const now = new Date().toISOString();
  openDb().prepare(`UPDATE proposals SET status='accepted', accepted_at=?, accepted_via=?, acceptance_note=?, kickoff_start=?, kickoff_end=?, kickoff_uid=?, updated_at=? WHERE rfp_id=?`)
    .run(now, via, note ?? null, kickoff?.start ?? null, kickoff?.end ?? null, kickoff?.uid ?? null, now, rfpId);
  log(AGENT, 'accepted', `Proposal ${rfpId} marked accepted (${via})`, 'success');
}

export function getProposal(rfpId) {
  return openDb().prepare('SELECT * FROM proposals WHERE rfp_id = ?').get(rfpId);
}

/** Returns true the first time a message key is seen (prevents double kickoffs). */
export function claimMessage(key, rfpId) {
  const r = openDb().prepare('INSERT OR IGNORE INTO processed_messages VALUES (?,?,?)').run(key, rfpId, new Date().toISOString());
  return r.changes === 1;
}

export function saveEvents(rfpId, events) {
  tx((d) => {
    const ins = d.prepare('INSERT INTO events (rfp_id, ts, agent, action, level, detail) VALUES (?,?,?,?,?,?)');
    for (const e of events) ins.run(rfpId, e.ts, e.agent, e.action, e.level, e.detail);
  });
}

export const query = (sql, ...params) => openDb().prepare(sql).all(...params);
