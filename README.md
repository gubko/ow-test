# RFP Agent: custom air freight proposals

An AI-assisted app for an air-cargo carrier's **RFP Response Team**. It takes a shipper's Request for Proposal (lanes + free-text requirements), routes every lane through the carrier's flight network, gets prices from the Pricing team by email, drafts the proposal, sends it, and closes the loop when the customer replies **ACCEPT**: kickoff invite plus a SQLite record.

AI agents do the reading and writing. **People make every commercial decision**, and the UI makes those checkpoints explicit. A live **Agent orchestration** panel shows what each agent is doing.

![Routing review](docs/img/05-routing-review.jpg)

## How it works

| Step | Agent(s) | What happens | Human checkpoint |
|---|---|---|---|
| 1. Upload | DataLoader | Reads lanes + shipper emails and the carrier's transit table from `.xlsx` | Choose the RFP |
| 2. Requirements | RequirementsAgent | Claude reads each shipper email; keyword rules read it independently | Lanes where AI and rules disagree |
| 3. Routing | RoutingAgent | Searches multi-leg routes; a service counts only if **every** leg offers it | Trade-offs, late lanes, unreachable lanes |
| 4. Pricing | PricingAgent, PricingTeam (mock), Mailer | Emails the Pricing team; a simulated reply comes back as free text; prices extracted and cross-checked | Approve the request; fill or fix flagged prices |
| 5. Proposal | QuoteAgent, Mailer | Data-driven quote table + an AI-written opening note | Review, edit, send |
| 6. Acceptance | InboxWatcher, KickoffAgent, Database | Watches the inbox for ACCEPT → `.ics` kickoff invite → SQLite log | Non-ACCEPT replies; manual "accepted by phone" button |

A full annotated walkthrough is in **[docs/UI-GUIDE.md](docs/UI-GUIDE.md)**, and a 7-minute presentation script in **[DEMO.md](DEMO.md)**.

## Design decisions

- **The AI never writes a number.** Routes, services and prices go straight from approved data into the proposal table. Claude writes only the prose (cover note, mock Pricing reply).
- **Two independent readers for anything extracted from free text.** Requirements: Claude + keyword rules. Prices: Claude + a deterministic parser. Disagreement → a person decides; nothing is silently guessed.
- **Routing is deterministic code, not AI.** Exhaustive search over simple paths (≤ 4 legs). Choice rule: fastest route with all services on time → otherwise on time with the fewest dropped services (slower all-services route offered as an alternative) → otherwise late (flagged) → unreachable (never invented).
- **Resilient AI layer.** Claude → Gemini → rules. Retries with exponential backoff and jitter on 429/5xx/529/timeouts/connection errors; no retry on bad keys; a circuit breaker skips a provider that is down. Degraded results are flagged for a person.
- **Email safety lock.** Every email goes to one configured demo inbox (`DEMO_RECIPIENT`); the intended audience is in the subject: `[TO: Pricing Team]`, `[TO: Customer]`. Without it the app runs in dry-run mode.
- **Idempotent close-out.** A reply and a button click (or two replies) can't create two kickoffs.

## Quick start

Requires **Node.js 22+** (built-in `node:sqlite`).

```bash
npm install
cp .env.example .env      # optional: add keys (see below)
npm start                 # → http://localhost:3000
```

Without any keys the app still runs end to end: keyword rules stand in for the AI, and emails are saved to `out/outbox/`.

### Configuration (`.env`)

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Claude (primary AI) |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Gemini (fallback AI) |
| `GMAIL_USER`, `GMAIL_APP_PASSWORD` | Send via Gmail SMTP and read replies via IMAP ([app password](https://myaccount.google.com/apppasswords)) |
| `credentials/google-oauth.json` + `npm run gmail-auth` | Alternative: Gmail API with OAuth |
| `DEMO_RECIPIENT` | The **only** address the app sends to |
| `INBOX_POLL_MS` | How often to check for the customer's reply (default 15000) |

See `.env.example` for retry/timeout settings.

## Scripts

| Command | |
|---|---|
| `npm start` | Web app |
| `npm test` | Unit tests (`node:test`, no keys or network needed) |
| `npm run lint` | ESLint |
| `npm run check-ai` | Ping Claude and Gemini with your keys |
| `npm run check-email` | Log in to Gmail and send a test email to `DEMO_RECIPIENT` |
| `npm run gmail-auth` | One-time OAuth sign-in for the Gmail API option |
| `npm run inbox-check` | One mailbox check for replies to the last proposal |
| `npm run db` | Print what's in the SQLite database |
| `npm run step1` … `step5` | The same pipeline as CLI steps (human decisions simulated) |

## Project structure

```
server.js                         Express API, session state, SSE event stream, inbox watcher
public/                           Single-page UI: stepper, human checkpoints, agent orchestration panel
src/events.js                     Event bus feeding the orchestration panel (+ saved timeline)
src/llm/index.js                  LLM gateway: Claude → Gemini, retry, circuit breaker
src/data/xlsxReader.js            Minimal .xlsx reader (unzip + XML)
src/data/loadWorkbook.js          Shipper lanes + transit table
src/agents/requirementsAgent.js   AI + rules extraction of special requirements
src/agents/routingAgent.js        Route search and OK / TRADE_OFF / LATE / UNREACHABLE
src/agents/pricingAgent.js        Pricing request, mock Pricing reply, price extraction + cross-check
src/agents/quoteAgent.js          Proposal email (AI cover note, data-driven table, send guardrails)
src/agents/kickoffAgent.js        Kickoff slot, .ics invite, database log
src/services/mailer.js            Gmail API / SMTP / dry-run, locked to DEMO_RECIPIENT
src/services/gmailApi.js          Gmail API over OAuth
src/services/inboxWatcher.js      IMAP / Gmail API polling, ACCEPT detection (ignores quoted text)
src/services/db.js                SQLite: proposals, proposal_lanes, events
scripts/                          CLI steps and diagnostics
test/                             Unit tests
data/                             Sample RFP workbook
docs/                             UI guide + screenshots
```

## Data model (SQLite, `db/rfp.sqlite`)

- `proposals`: one row per RFP, with status (`sent` / `accepted`), how it was accepted, totals and kickoff time
- `proposal_lanes`: every lane, with route, transit days, requested / fulfilled / missing services, price per ton and estimated total
- `events`: the full agent and human timeline for audit
- `processed_messages`: replies already handled (prevents double kickoffs)

## Limitations and next steps

- One active RFP at a time in the UI (the database keeps all of them).
- The Pricing team's reply is simulated, as the brief specifies; the extraction and cross-check would work unchanged on real replies.
- Reference prices (used for sanity ranges and as a suggestion) come from a simple cost model.
- Next steps: multi-user auth, a reply-to-Pricing loop for held lanes, partial acceptance per lane.
