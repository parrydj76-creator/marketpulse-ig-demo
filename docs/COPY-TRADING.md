# Copy trading on the IG DEMO account

Status: **built and tested against the mock IG server. Not yet connected to any real trader feed, and never run against the real IG demo API.**
This module replicates other traders' positions on your IG DEMO account through the existing `ig-exec` engine. Nothing in it fabricates traders, statistics, endpoints or signals.

## 1. What was found in the repository
- `ig-exec/` already provides a demo-only IG client (live-account guard), idempotent order placement, broker-side stop/limit, confirmation, reconciliation, restart recovery, kill switch and Postgres persistence. All of it is reused unchanged. One additive change: `ExecutionEngine.modifyPosition()` (stop may only be **tightened**, never widened or removed) and a public `rules()`.
- `research/` (strategy tournament, shadow testing, calendar, pip-value maths) is reused for the news blackout and GBP pip values.
- `server.js` gets two small additive changes: the JSON parser keeps the raw request bytes (needed to verify webhook signatures), and `/api/admin/copy` is mounted when `COPY_TRADING_ENABLED=true`.

## 2. Signal providers (verified from official documentation, 2026-12-08)
| Provider | Can a Node bot receive other traders' trades? | Cost | Verdict |
|---|---|---|---|
| **eToro** (public API, `api-portal.etoro.com`) | **Yes, by polling.** `GET /api/v1/user-info/people/{username}/portfolio/live` returns that user's open positions (id, open time, open rate, buy/sell, leverage, stop rate, take-profit rate, investment %). 60 requests/60 s. A rankings API and trade-history endpoint also exist. | API is free for fully verified eToro accounts (eToro FAQ). Access can depend on country. | **Only viable provider found. Integrated (polling).** |
| MQL5 Signals | No. Subscriptions work only inside MetaTrader and copy into a MetaTrader account. | Free and paid signals. | Not usable with IG's REST API. |
| Myfxbook | Marginal. API gives your own and watched accounts only, history capped at the last 50 transactions, no leaderboard endpoint. Not a licensed signal feed. | Free. | Not used. |
| Darwinex | No. Underlying trades are deliberately encrypted; the API exposes DARWIN-level quotes/scores, not trader orders. | n/a | Not usable. |
| Collective2 | Unverified. API v4 has leaderboard and strategy details; focus is stocks/futures; IG support and costs not verified. | Not verified. | Not integrated. |
| ZuluTrade | Unverified. A REST reference exists, but only provider-side (submitting signals) was found. | Not verified. | Not integrated. |
| FX Blue | Not researched. | — | Not integrated. |

**Dependency you must supply:** an eToro account with API keys, plus `ETORO_INSTRUMENT_MAP` (eToro instrumentId → pair). I did not assume any ids. Check eToro's API terms and your region before relying on it.

**Latency and fidelity.** eToro is polled, so a signal is at least one poll interval old, and entries are eToro CFD prices, not IG prices. The system measures and reports the difference; it does not hide it.

**Any other licensed feed** can push signals to `POST /api/admin/copy/webhook`, authenticated with HMAC-SHA256 (`x-timestamp`, `x-signature = sha256=HMAC(secret, "<timestamp>.<rawBody>")`, 60 s replay window). Body: `{provider, traderId, event: OPEN|MODIFY|PARTIAL_CLOSE|CLOSE, positionId, pair, direction, entry, stop, tp, openedAt, sizePct}`.

## 3. Trader selection: what exists and what does not
Implemented and tested (`copy-trading/src/scoring.js`): the full screen (12+ months, 100+ trades, net positive, profit factor > 1.5, max drawdown < 15 %, monthly consistency, no single-trade reliance, martingale detection, grid detection, leverage cap), the 0-100 score with your weights (risk-adjusted 25, drawdown 25, consistency 20, profit factor 15, history 10, reliability 5), a ranked top 20, and a diversified top 5 (one trader per strategy group, correlated return streams skipped).

**Not available: a real ranked list.** No verified trade histories were accessible to me, so I have not named or ranked any real trader and will not. The eToro rankings and history endpoints are intentionally not integrated because their response schemas were not verified. You import verified closed-trade history (dashboard → *Import verified trader history*, or `POST /api/admin/copy/rank`), and the ranking is computed from that.

## 4. Per-signal pipeline
poll → diff against the previous snapshot (first snapshot is a **baseline**: trades already open are never copied) → validate (instrument supported, stop present and on the right side, not stale, not from the future, not a mirrored position) → trader approved/active, feed healthy → hard filters (spread, entry deviation, signal age, reward:risk, high-impact news, trader loses on this pair, correlated currency exposure, duplicates, portfolio limits) → confidence score (default minimum 75) → GBP-risk position size from live IG rules → `ig-exec` places the order with a broker-side stop. **All failing reasons are recorded**, not just the first. A signal is evaluated once; a rejected signal is never retried later at a worse price.

Source events are mirrored where safe: **close** closes the copy; **stop/limit change** is applied only if it tightens our stop (never widens, never removes); **partial close** is recorded but not copied (IG's minimum size cannot be split).

Modes: **A direct**; **B consensus** (waits for ≥2 *independent strategy groups* on the same pair and direction within the window, trades once, aborts on conflict).

## 5. Risk
Defaults as specified (£25/trade, £100/day, 3 trades, £75 combined, 5 % drawdown), all persisted. Ceilings the API cannot exceed: £100/trade, £500/day, 5 trades, £500 open risk, 10 % drawdown. Risk is a fixed budget; nothing scales up after losses (tested). Five consecutive copied losses, a copied drawdown of 2 % of equity, a size/frequency behaviour shift, or PF < 0.8 over 30+ copies (after a 14-day hysteresis) auto-suspends a trader. Replacement is only *suggested*; you re-approve.

### Important finding: £25 risk rejects almost everything
Your own acceptance runs show IG's minimum size on the CFD epics is 1.0 (≈ £7.68/pip on EUR/USD). At £25 risk the stop would have to be under about 3 pips. The module therefore rejects with `MIN_SIZE_EXCEEDS_RISK` (it never rounds size up). To trade at all you must either raise the per-trade limit (the 12-pip example needs ≈ £95; ceiling £100) or verify smaller contracts (for example MINI epics) on your demo account. Note that `ig-exec`'s boot allow-list (`MAJOR_EPICS` in `ig-exec/src/execution/index.js`) permits only the seven `.CFD.IP` epics, so using MINI epics would need a deliberate, reviewed code change.

## 6. Deploying (no terminal)
1. GitHub: open the repo → **Add file → Upload files**, drag in the contents of this ZIP (keep folder structure), commit.
2. Render → your service → **Environment**: add the variables from `render.env.example` ("Copy trading" block). Keep `COPY_TRADING_ENABLED=true` only once `IG_EXEC_ENABLED=true` already works.
3. Render redeploys. Open `https://<your-app>/copy.html`, paste `ADMIN_TOKEN`, **Connect**.
4. Import verified history → approve traders → **Apply profile** (lets ig-exec hold several positions) → raise risk if needed → **Enable copying**.
5. Watch the *Rejected signals* list for a few days before trusting anything.

## 7. Reliability limits you should know
- **Render:** `render.yaml` uses the paid `starter` plan with a disk, which does not sleep. On a free instance the process sleeps, polling stops and signals are missed. Copy state is stored in Postgres (`bot_state`), not on the ephemeral filesystem; without `DATABASE_URL` nothing persists.
- If the feed is unhealthy (3 failures or 90 s without a successful poll) no new positions open; existing ones stay under broker stops and are still closed when the feed returns.
- `modifyPosition` and the copy flow are tested against the project's mock IG, not the real IG demo API. Run one supervised demo cycle before leaving it unattended.
- Equity and drawdown shown are realised copy P&L from the configured starting equity; the IG account balance is not read.
- The ig-exec risk profile is shared: it also changes limits for the v2000 signal bridge. Do not run both against the same account without thought.

## 8. Not built yet
- **Backtesting of copy strategies (spec §9)**: no verified historical signal data exists to run it on. It should be built once real histories are imported, using the existing research engine for spreads, slippage and Monte Carlo.
- Daily automatic re-ranking and stored ranking history (the ranking function exists; scheduling and history storage do not).
- eToro rankings/history ingestion, pending schema verification with real API keys.
- Dashboard: no per-pair performance charts; contribution is shown per trader.

## 9. Tests
`npm run test:copy` — 26 tests plus 1 conditional (units, full lifecycle against mock IG incl. restart recovery, feed outage, kill switch, consensus, limits). One additional HTTP-layer test runs only where `express` is installed.
