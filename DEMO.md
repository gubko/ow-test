# Demo script (about 7 minutes)

## The day before
1. `npm run check-ai`: Claude ✓ (Gemini ✓ or 503 is fine; it's the fallback)
2. `npm run check-email`: ✓ test email arrives
3. `npm test`: all green
4. Open Gmail in a second browser tab and clear old demo emails (search `RFP Agent`)

## Start
```bash
cd ~/Projects/_OW/rfp-agent && npm start
```
Open **http://localhost:3000**. If a previous run is on screen, scroll down and click **Start a new RFP**.

Layout to point out: **steps across the top**, **work area** in the middle, **Agent orchestration** on the right (live). Amber = a person is needed. The top-right pills show Claude / Gemini / email status.

---

## 1. Upload (20 s)
Click **Use sample RFP (100 lanes)**.

> "The shipper sent 100 lanes. Each has a free-text email with special requirements. Watch the right panel: the DataLoader reads the workbook, then the RequirementsAgent sends the emails to Claude in batches."

## 2. Requirements (60 s)
> "Two independent readers: Claude understands paraphrases ('keep between 2 and 8 degrees'), and deterministic keyword rules double-check it. Where they disagree, the lane comes to a person instead of being guessed."

- If lanes are flagged: show one, tick the right box, **Confirm**.
- Click **All lanes** to show the extracted requirement chips.
- Click **Approve requirements → Route lanes**.

## 3. Routing (90 s) *(main human checkpoint)*
> "We don't fly direct on every lane, so the RoutingAgent searches the network for connections. A special service only counts if **every** leg offers it. That's deterministic code, not AI: routes must be exact and auditable."

Point at the KPI cards: **45 OK · 40 trade-off · 10 late · 5 unreachable**.
- **L004 GRU→SIN**: on time but no fragile handling on the direct flight; a slower route has everything. "This is a commercial decision, so it's the person's call." Click **Accept suggested** or **Use GRU→DXB→MIA→SIN**.
- **L001 FAI→SIN**: "ANC and FAI only connect to each other. No route exists, so we decline it rather than make something up."
- Use the bulk buttons for the rest → **Approve routing**.

## 4. Pricing (90 s)
> "The app drafts the request to the Pricing team. A person approves it before it goes out."

Click **Approve & send to Pricing team**. In Gmail: `[TO: Pricing Team] …` with the mock reply in the same thread.

> "The Pricing reply is simulated by Claude: a human-style email with mixed formats like '$1,240/t' and 'USD 1240 per tonne'. The PricingAgent extracts every price with AI, and a separate parser cross-checks each one. Pricing held back two heavy lanes for a capacity check, so they come to us."

For the 2 flagged lanes: **Use reference price** (or type a number) → **Approve prices**.

## 5. Proposal (60 s)
> "Key design rule: **the AI never writes a number.** Routes, services and prices go straight from the approved data into the table. Claude writes only the opening note. The send button is blocked if any served lane lacks a price or route."

Show: green = services provided, red = not available, amber = over max transit, "lanes we cannot serve" at the bottom. Optional: **Edit text**, add a sentence.
Click **Send proposal to customer**.

## 6. Acceptance (60 s)
In Gmail: open `[TO: Customer] Proposal for RFP …` → **Reply** → type `ACCEPT` → Send.

> "The InboxWatcher reads the mailbox every 15 seconds. It only counts the customer's own words: the quoted proposal also contains 'ACCEPT', and that's ignored. A reply like 'can you do better on L004?' is flagged for a person instead."

Within about 15 s: **✓ Proposal accepted**, kickoff Wednesday 10:00, invite in Gmail with Yes/No/Maybe, and the database tables shown on screen.

> "If the customer accepts by phone: **Customer accepted (manual)**. Same result, and it can't double-book the kickoff."

## 7. Close (30 s): resilience
Click the **⚠ Retries & fallbacks** filter in the agent panel.

> "If Claude is overloaded, the gateway retries with backoff, then falls back to Gemini, then to rules, and flags the result. Nothing silently fails. Every step is logged to SQLite for audit."

---

## Where a person is required (summary slide)
| Step | What the person decides | Why not automatic |
|---|---|---|
| Requirements | Lanes where AI and rules disagree | Wrong requirement means wrong route and price |
| Routing | Trade-offs, late lanes, unreachable lanes | Commercial judgement: speed vs. service |
| Pricing request | Approve before sending | Internal email goes out under the team's name |
| Prices | Missing / conflicting / out-of-range prices | Money |
| Proposal | Review, edit, send | Customer-facing commitment |
| Customer reply | Non-ACCEPT replies (questions, negotiation) | Needs a human response |

## If something goes wrong live
| Problem | What to do / say |
|---|---|
| Claude slow or 503 | Keep going; point at the retry/fallback events in the panel |
| Gmail not arriving | Pill says `Email: smtp`? Check spam. Otherwise continue in dry-run (saved in `out/outbox/`) |
| ACCEPT not detected | Click **Check inbox now**; else **Customer accepted (manual)** |
| Page looks stuck | Refresh the browser; state is saved on the server |
| Need a clean slate | Stop server, delete `out/session.json`, `npm start` |
