# RFP Agent: UI walkthrough

Annotated screenshots of one complete run of the sample RFP (100 lanes). **Claude was live** for every AI step: reading requirements, writing the mock Pricing reply, extracting prices and writing the proposal's opening note.
Email ran in **dry-run** for these captures (the capture machine can't reach Gmail), so emails were saved to `out/outbox/` instead of sent. With Gmail configured, the header shows `Email: smtp` and the inbox watcher runs.

**Colour key for callouts:** 🟧 amber = a person must act · 🟪 violet = AI / agents · 🟦 blue = information · 🟩 green = go / done · 🟥 red = blocked or failed

---

## 1. Start

![Start screen](img/01-start.jpg)

1. **Progress bar**: the 6 steps. A 👤 badge shows how many items wait for a person.
2. **Health pills**: Claude, Gemini and email status, updated live.
3. **Start**: use the sample RFP or upload a shipper `.xlsx`.
4. **Agent orchestration**: live view of what each agent is doing.

## 2. Requirements

![Requirements running](img/02-requirements-running.jpg)

1. Long steps run in the background, so the page never freezes.
2. The agent's status chip switches to *working*.
3. Every Claude call appears in the feed as it happens.

![Requirements: all lanes](img/04-requirements-all.jpg)

1. **Auto-accepted vs. needs you.** Claude and the keyword rules each read every email. In this run they agreed on all 100 lanes, so nothing was flagged.
2. The shipper's free-text email.
3. The requirements extracted from it.
4. **Approve → routing**. This button stays locked while any lane is flagged.

> If Claude and the rules disagree on a lane, it is highlighted in amber with the reason, and the person ticks the correct services and clicks **Confirm**.

## 3. Routing (main human checkpoint)

![Routing review](img/05-routing-review.jpg)

1. **Your call: 55 lanes** can't be fully served as requested.
2. **Buckets**: OK 45 (16 direct, 29 connecting) · Trade-off 40 · Late 10 · Unreachable 5. Click a card to filter.
3. **Trade-off lane**: on time, but fragile handling isn't offered on GRU→SIN. A slower route has every service. The person chooses: accept the suggested route, use the alternative, or decline the lane.
4. The RoutingAgent posts every lane that needs a person to the feed.

![Unreachable lanes](img/06-routing-unreachable.jpg)

1. **No route exists** (ANC and FAI only connect to each other). The app recommends declining; it never makes up a route.
2. **Bulk decisions** for the remaining lanes.

![Routing decided](img/07-routing-decided.jpg)

1. Every decision is recorded with **who made it** (e.g. "RFP team (bulk)").
2. Multi-leg routes. A service only counts if **every** leg offers it.
3. The approve button unlocks once nothing is pending.

## 4. Pricing

![Pricing request](img/08-pricing-request.jpg)

1. **Your call**: approve the email to the Pricing team before it goes out.
2. The request (95 lanes) can be edited.
3. Send. It goes to the demo inbox with the subject `[TO: Pricing Team]`.

![Pricing loop running](img/09-pricing-running.jpg)

1. The pricing loop runs: send the request → Claude writes the Pricing team's reply → extract prices.
2. The mock Pricing team agent is working.

![Pricing review](img/10-pricing-review.jpg)

1. **The Pricing team's free-text reply** (mock, written by Claude in mixed formats: `$1,790/t`, `USD 2020 per ton`).
2. **Held by Pricing**: no price yet (capacity check). A person enters one or uses the reference price.
3. **Cross-checked ✓**: Claude's reading matches an independent parser.
4. **Locked** until every lane has a price.

### The cross-check catching a real error (from an earlier run)

![Cross-check](img/10b-pricing-crosscheck.jpg)

In that run, Pricing wrote: *"L016 JFK-ATL and L017 ORD-AMS are at 1,615 and 1,855 USD per ton respectively."*
Claude read L016 correctly as **$1,615**; the backup parser read **$1,855**. Because the two disagreed, the lane was **flagged for a person instead of quoted wrong**.

## 5. Proposal

![Proposal](img/11-proposal.jpg)

1. **Exceptions at a glance**: 45 fully served · 39 on time with a service missing · 11 over max transit · 5 can't serve.
2. **Preview / edit** before sending. If the person edits, exactly their text is sent.
3. **Claude wrote only the opening note.** Every route, service and price in the table comes straight from the approved data, so the AI never writes a number.
4. Send to the customer. Sending is blocked if any served lane lacks a route or price.

![Proposal table](img/12-proposal-table.jpg)

1. Per lane: the route, green = service provided, red = not available, amber = over the customer's max transit days, plus price per ton and estimated total.

## 6. Acceptance

![Awaiting customer](img/13-awaiting.jpg)

1. Waiting for the customer.
2. **Demo:** reply `ACCEPT` to the proposal in Gmail. The inbox watcher checks every 15 s and ignores the quoted proposal text (which also contains "ACCEPT").
3. **Check inbox now** checks immediately.
4. **Backup:** use this button if the customer accepted by phone. It can't double-book the kickoff.

![Accepted](img/14-accepted.jpg)

1. **Accepted**, with a kickoff invite (`.ics`) for 2 business days later at 10:00 Toronto time.
2. **SQLite**: the proposal, all 100 lanes (route, services, price) and the full event timeline.
3. The full audit trail of agent and human actions.

![Human checkpoints](img/15-feed-human.jpg)

1. **Needs a person** filter: every moment the agents handed a decision to a person.
2. All agents finished.

## 7. Resilience: what an AI outage looks like

![Resilience](img/16-resilience.jpg)

Captured with Claude deliberately pointed at a dead address and Gemini unreachable:

1. **The outage shows in the header**: both providers are marked *down (cooling off)*.
2. **The feed shows the whole chain**: Claude retried with increasing waits → circuit opened → fell back to Gemini → down → keyword rules. Nothing fails silently.
3. **A person is told to spot-check**, because the AI didn't read these emails.

---

## Found and fixed during this UI test
| Issue | Fix |
|---|---|
| A Claude connection failure (the SDK's `APIConnectionError`) wasn't retried, so the header kept showing Claude as up during an outage | Connection errors are now retried and mark the provider down (new unit test) |
| With the AI down, the page also said "✓ AI and rules agree on every lane" | That message is hidden when the AI was unavailable |
| After a server restart, the agent panel was empty | The event timeline is saved with the session and restored on start |
| The header showed "0 lanes" while an RFP was loading | It now shows "loading…" |
