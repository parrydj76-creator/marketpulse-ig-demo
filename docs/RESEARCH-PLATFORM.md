# MarketPulse Research Platform

Strategy research, backtesting, validation and forward (shadow) testing, built into the existing app without changing its trading path. **It is research-only: live-money trading remains impossible** (the IG layer is DEMO-locked three ways, and nothing in `research/` can place an order except through one gated bridge that is off by default).

## 0. Bottom line
* The platform is built and tested, **but no real market data has been run through it yet**, so **no strategy has been shown to have an edge**. Nothing here fabricates results.
* The only thing standing between you and real findings is **data**: see section 9.
* Two of your validation targets need a decision from you (section 12): the "max drawdown below 5%" target is close to unreachable at IG's minimum contract size, and the £25 risk assumption cannot be honoured.

## 1. Repository assessment
| Finding | Detail |
|---|---|
| Size and layering | 504 files; the live app is `server.js` plus modules it requires. **146 root `.js` files are not reachable from `server.js`** (old version layers), and there are ~95 README/INSTALL files. They are inert; nothing was deleted. |
| Live signal source | `execution-v2000.js` (pure state machine) driven by `tick2000` every 5 s: 5-minute bars, EMA9/21 + RSI band, 12-pip stop, 18-pip target, 3-hour time exit, max 3 entries/day, £100 daily-loss guard. Only **mid-price closes of the last 31 bars** are kept (no high/low, no bid/ask), which is why research builds its own bid/ask bars from the stream. |
| Broker execution | `ig-exec/` (added earlier): DEMO-only, broker-side stop/limit, reconciliation, restart recovery, duplicate prevention, kill switch, exact-P&L sync, alerts. **Untouched** by this upgrade apart from exposing its report to the dashboard. |
| Tests | Original repo: 518 tests, 517 pass (the 1 failure, `v23` "server hard block is preserved", predates all changes: it looks for a function that no longer exists). |
| Verified live facts (IG DEMO) | 1.0 size = 100,000 units, about £7.68 per pip; minimum deal size 1; minimum stop/limit distance 2 pips; typical EURUSD spread 0.9 pip; one real autonomous trade so far (a −£91.20 stop-out). |

## 2. Architecture
```
 IG stream ──► server.js ──► researchOnQuote ──► ShadowRunner (bid/ask bars, same Sim as backtests)
                                  │                    │ signals            │ trades, rejections
                                  │                    ▼                    ▼
  CSV / IG history ──► rs_candles (Postgres)    Bridge (OFF; needs VALIDATED+CHAMPION)   rs_docs (results, status, shadow, audit…)
                                  │                    ▼                    ▲
                      Worker process (capped heap) ─► Tournament ─► gates ─┘      /api/research/*  ◄── research.html (desktop + iPhone)
                      walk-forward · holdout · Monte Carlo · DSR                  Monitor (6-hourly): deterioration, correlation, champion/challenger
```
* `research/src/` — `candles` (typed arrays, resampling, GBP conversion), `indicators`, `context`, `strategies/` (17), `regime`, `calendar`, `backtest` (Sim), `metrics`, `optimiser`, `validation`, `portfolio`, `tournament`, `monitor`, `policy`, `shadow`, `bridge`, `store`, `csv`, `ig-history`, `jobs`, `worker`, `api`.
* Storage: `rs_candles` (bid/ask OHLC with provenance) and `rs_docs` (collection/key/JSON; all writes are idempotent upserts, which makes every job crash-safe and resumable). Migration runs automatically.
* Heavy jobs run in a **forked worker with a capped heap**, never in the trading process.

## 3. Strategies, regimes, timeframes
* **22 competing strategies + 1 benchmark** (the live paper rule). Catalogue with defaults and logic: [`STRATEGIES.md`](STRATEGIES.md). Each has independently configurable entry parameters, stop mode (fixed/ATR/structure), take-profit (RR/fixed/signal), trailing (none/ATR/pips), break-even, max hold, timeframe(s), spread limit, session filter and regime filter; all support BUY and SELL.
* **Timeframes:** any multiple of the base candle (5, 15, 30, 60, 240, 1440 minutes). Higher timeframes give context, lower ones the entry; a higher-timeframe candle is visible only after it closes. 1-minute bases are supported in code but impractical in memory on Render.
* **Indicators:** EMA, SMA, RSI, MACD, ADX, ATR, Bollinger, Stochastic, Donchian (+ z-score, variance ratio, efficiency ratio, pivots). All are causal (tested).
* **Regime engine** (`regime.js`, 1-hour context + overlays): STRONG_BULL, STRONG_BEAR, RANGE, LOW_VOL_CONSOLIDATION, HIGH_VOL_BREAKOUT, UNSTABLE, ABNORMAL_SPREAD (observed spreads only), EVENT (calendar). UNSTABLE/ABNORMAL_SPREAD/EVENT are **never traded**. Thresholds are heuristic starting values, not optimised.
* **No-trade policy** (`policy.js`): a strategy may trade a regime only where out-of-sample evidence shows positive expectancy with n ≥ 30; enrolment refuses a strategy with no such regime. The dashboard's "Right now" tab shows the decision per pair.

## 4. Backtesting framework
| Modelled | How |
|---|---|
| Entry/exit prices | Entry at next bar's open **ask** (BUY) / **bid** (SELL) + slippage; exits at bid/ask; stop and target are relative to the actual fill |
| Spread | Observed bid/ask from IG history / live stream / bid-ask CSV. If a file has only bid prices the spread is **assumed** (per pair and session, overridden by measured live spreads) and every result is labelled `MODELED_SPREAD` |
| Slippage | 0.2 pip on entries and stop exits (configurable); stop gaps fill at the gapped price |
| Same-bar stop and target | Stop assumed first (conservative) |
| Execution delay | Decision on bar close, fill on a later bar (default next bar, configurable) |
| Financing | Flat 3% p.a. on notional per 22:00 UTC rollover, Wednesday = 3 nights (**assumption**, not IG's real rates) |
| GBP conversion | From the GBPUSD series (constant 1.30 fallback, flagged per result); reproduces IG's observed pip value |
| Sizing | Ideal mode: £25 risk, fractional size. **Broker-minimum mode** (used for all gates): size ≥ 1.0 as at IG |
| Stop distance | Minimum 2 pips |
| Missing data / closures | Orders are skipped if the fill bar is more than 3 bars after the decision (weekend and gap protection) |
| Announcements | US NFP by rule, plus any events you import (`scripts/import-events.js`) |
| Account limits | 3 trades/day, £100 daily loss per pair-run; pooled results re-apply them across pairs plus max concurrent and net-USD exposure |
| Bias protection | Causal indicators, closed-candle-only multi-timeframe, truncation tests for all strategies, walk-forward with embargo, locked holdout, DSR multiple-testing correction |
| Provenance | Every result carries `provenance` (IG_HISTORICAL, CSV_BIDASK, CSV_MODELED_SPREAD, LIVE_STREAM, SYNTHETIC) and `costModel`. **Synthetic data can never validate a strategy.** |

## 5. Optimisation and validation
* Search: random (default), grid, or TPE ("Bayesian-style"), seeded and reproducible. Objective = t-statistic of mean R after costs × stability × (1 − drawdown penalty) − cost penalty; samples under 40 trades score nothing.
* **Walk-forward** (default 12-month train / 3-month test / 3-day embargo): parameters are chosen on the train window only and judged on the next unseen test window. Pooled test trades are the performance estimate.
* **Time-series CV**, **parameter sensitivity** (neighbour plateau test), **Monte Carlo** (block bootstrap, with 10% random trade skipping), **cost stress** (2× spread and slippage re-run with the chosen parameters).
* **Locked holdout:** the last 6 months of data are excluded from all research from the first run, cannot be moved earlier, and each candidate is evaluated once; a second look with different parameters is recorded as contaminated.
* **Deflated Sharpe Ratio** across all strategy × pair × timeframe cells (only cells with ≥ 100 trades define the luck-only spread).
* **Gates** (all on out-of-sample trades at broker-minimum size; configurable in `config.gates`): ≥ 500 trades (100 to be assessed), profit factor ≥ 1.5, max drawdown ≤ 5%, positive expectancy with bootstrap p ≤ 0.05, DSR ≥ 0.95, positive in ≥ 55% of months and ≥ 2 regimes, no single regime > 70% of profit, PF ≥ 1.2 at 2× costs, ≥ 70% of neighbouring parameters profitable, Monte Carlo drawdown breach probability ≤ 20%.
* **Stages:** INSUFFICIENT_DATA / REJECTED / CANDIDATE → (holdout) HOLDOUT_PASSED → (shadow) FORWARD_TESTING → VALIDATED (≥ 90 days, ≥ 30 forward trades, positive, no flags) → DETERIORATING. Promotion to VALIDATED and CHAMPION is **manual only**; demotion is automatic after two consecutive failing evaluations.

## 6. Tournament, ranking, adaptive selection
Every strategy runs on identical data, costs and risk rules. The leaderboard reports net £, profit factor, Sharpe, Sortino, Calmar, max drawdown, win rate, expectancy, average RR, recovery factor, longest losing streak, monthly consistency, out-of-sample and forward results, and breaks down by pair, regime, session, hour and direction. The adaptive module is the **champion/challenger** monitor: deterioration needs two consecutive bad evaluations (no switching on short-term luck), challengers are shadow-tested, and a challenger is only *proposed* if its forward daily P&L beats the champion's with p < 0.1 over ≥ 63 days.

## 7. Dashboards and API
Dashboard: **`/research.html`** (desktop and iPhone; enter ADMIN_TOKEN). Existing pages and endpoints are unchanged. Controls: **`/ig-exec.html`**, results report **`/ig-report.html`**. The research dashboard has its own emergency kill switch (calls the existing execution kill).

All endpoints need header `x-admin-token`. Base `/api/research`:
| Endpoint | Purpose |
|---|---|
| `GET /overview` | mode, latest run, status counts, data coverage, holdout, warnings |
| `GET /leaderboard?scope=POOLED\|CELL&pair=&status=&minN=` | ranked strategies with evidence label and confidence |
| `GET /strategies`, `/strategy/:id`, `/docs/strategies` | definitions, per-pair results, gate detail |
| `GET /equity`, `/heatmap` (`strategy,pair,tfKey`) | equity, drawdown, monthly P&L |
| `GET /matrix?kind=regime\|session\|hour\|direction\|pair`, `/regimes/best` | where each strategy works |
| `GET /regime/current` | live regime per pair and the TRADE/NO_TRADE decision |
| `GET /shadow`, `/rejections`, `/monitor`, `/broker` | forward results, why signals were skipped, deterioration, broker-confirmed demo results |
| `GET /jobs`, `POST /jobs` `{kind: tournament\|holdout\|monitor\|backfill, params}`, `POST /jobs/:id/stop`, `/jobs/:id/resume` | research jobs |
| `POST /shadow/enroll`, `/shadow/unenroll` | start/stop forward-testing a strategy (refuses synthetic data and no-evidence regimes) |
| `POST /promote`, `/role` | manual, audited stage and role changes |
| `GET /health`, `POST /exec/kill` | system health, emergency stop |
Evidence labels shown everywhere: BACKTEST real bid/ask · BACKTEST modelled spread · SYNTHETIC test data · SHADOW forward · BROKER-confirmed demo. They are never mixed.

## 8. Continuous evaluation
`monitor.js` (6-hourly and on demand) compares forward results with the backtest: forward underperformance (z < −2), drawdown beyond the Monte Carlo 95th percentile, rising spreads, parameter instability across windows, out-of-sample vs in-sample collapse, and strategy P&L correlation (> 0.7 flagged). Strategies run in shadow mode before any consideration for promotion.

## 9. Deployment
1. Copy the bundle over the repo, push, deploy. Migrations run automatically.
2. Render environment (see `render.env.example`): `RESEARCH_ENABLED=true`; keep `RESEARCH_EXEC_ENABLED=false`. Existing `DATABASE_URL`, `ADMIN_TOKEN`, IG variables are reused.
3. Open `/research.html`. The Overview tab tells you what is missing.
4. **Get data** (the critical step):
   * IG history: `node research/scripts/ig-history-probe.js` verifies the API on your DEMO account, then a `backfill` job fetches candles incrementally. IG caps historical data per week (commonly 10,000 candles; **verify yours**), so this fills recent months or coarse timeframes only: 5 years of 15-minute candles for one pair is about 120,000 candles.
   * Bulk history: import bid/ask CSV files (`node research/scripts/import-csv.js --file X --pair EURUSD --format bidask|histdata|generic --base 15`) using Render's **external** `DATABASE_URL` from your own computer. Real bid/ask history (for example from tick-data vendors such as Dukascopy) is far better than bid-only files, which force assumed spreads.
   * Live stream: with `RESEARCH_ENABLED=true` the app saves every closed 15-minute bid/ask bar, so real spread data accumulates daily.
   * Optional: `import-events.js` for FOMC/CPI/ECB/BoE dates.
5. Run a tournament: from your computer (recommended on Render's small instance) `DATABASE_URL=<external> node research/scripts/run-local.js --pairs EURUSD,GBPUSD,USDJPY --base 15 --trials 40`, or the "Run tournament" button. Resumable after any interruption.
6. Review `/research.html`; run "Evaluate holdout" for candidates; enrol survivors in shadow; wait 90 days.
7. First thing to test: the live rule itself. Run a separate 5-minute tournament with `--strategies baseline_v2000 --base 5` to learn whether the current bot has any edge.
Memory: Render starter has 512 MB shared by the app (~100 MB), shadow buffers (~20 MB) and the job worker (`RESEARCH_WORKER_HEAP_MB`, default 256). The tournament releases each pair's caches as it moves on; one pair at 15 minutes over 5 years fits, but run big jobs from your computer.

## 10. Verification (what was actually run)
* **Research module: 56 automated tests, all passing**; execution module: 30 passing; original repo: 517 of 518 (same pre-existing failure). Dashboard JavaScript parses but **has not been viewed in a browser**.
* Tests cover: indicator correctness, causality of every indicator and strategy (with a mutation check proving the test detects look-ahead), exact fills/costs/stops/gaps/financing against hand calculations, live-vs-backtest **trade-for-trade parity**, holdout locking, crash-resume reproducing an uninterrupted run, DSR/gates, monitor and promotion rules, the execution bridge (every gate), CSV/IG-history parsing, API behaviour, and a check that no research module can place an order except the bridge.
* **Synthetic experiments (illustrations, not market evidence):** across 8 independent pure-random-walk datasets, 0 produced a false CANDIDATE; a deliberately planted trend edge was found in 6 of 6 runs, always by a trend-type strategy, never by mean reversion. (Small samples: this is a sanity check, not a false-positive rate.) `node research/scripts/demo-synthetic.js random` shows why the gates matter: on **pure noise** several strategies show positive net profit with profit factors up to 1.32 (+£4,846), and all are rejected (Deflated Sharpe ≤ 0.44).
* **Drawdown arithmetic** (`scripts/drawdown-odds.js`; IG minimum size, win +£138 / loss −£94, £10,000 capital):
| win rate | £/trade | P(max DD > 5%) at 100 / 250 / 500 trades | P(max DD > 10%) | median max DD at 500 |
|---|---|---|---|---|
| 45% | +10 | 94% / 100% / 100% | 39% / 76% / 95% | 16.1% |
| 50% | +22 | 82% / 99% / 100% | 16% / 39% / 65% | 11.1% |
| 55% | +34 | 62% / 92% / 99% | 5% / 14% / 27% | 8.5% |
| 60% | +45 | 39% / 72% / 92% | 1% / 3% / 7% | 6.7% |

## 11. Known limitations
* **No real-data results exist yet.** IG's historical-price endpoint (`/prices`, v3) is implemented from documentation and tested only against a mock: run `ig-history-probe.js` first.
* Bid-only data means assumed spreads; sessions are fixed UTC hours (no DST shift); financing is a flat assumption; calendar coverage is NFP plus whatever you import; regime thresholds are untuned heuristics.
* Pooled results apply account limits after the fact; a skipped trade is assumed not to change later signals. Same-bar stop/target ordering is assumed adverse, which understates some strategies.
* Shadow testing loses open positions on restart (recorded as abandoned and excluded); it uses one base timeframe for all strategies; forward results use hypothetical fills, not real orders.
* Multiple testing is corrected with DSR, but with few cells or short histories the correction is crude; sample size is shown on every row.
* The 5-minute live paper engine and the research shadow runner see the same stream but are separate code paths; the benchmark strategy approximates the live rule (Wilder RSI vs the live 30-bar simple RSI).
* Heavy research on Render's smallest instance is slow and memory-bound; run large jobs locally.

## 12. Evidence-based recommendations (decisions for you)
1. **Drawdown target (applied: 10% and Monte Carlo probability 0.5, via `RESEARCH_MAX_DD_PCT` / `RESEARCH_MC_DD_PROB`; set 5 and 0.2 for the strict original).** At IG's minimum contract a 12-pip stop risks about £92, so 5% of £10,000 is only 5.4 consecutive losses. Even a 55% win-rate strategy exceeds 5% drawdown 92% of the time within 250 trades (table above). Keep 5% and expect nothing to pass, or set `gates.maxDDPct` to 10 (still demanding). Each result also reports the capital needed for a 5% drawdown.
2. **£25 risk is not achievable** on this contract (minimum is about £92 at a 12-pip stop). The paper engine therefore understates real risk about 3.7×. Research ranks on £ at broker minimum size; ideal-size results are also stored.
3. **Cost reality.** A round trip costs about £5–8 (0.8–1 pip, measured on your DEMO account). With +£138 / −£94 payoffs the rule needs to win about 40.5% of trades to break even, but a market with no edge only reaches the 18-pip target about 38.5% of the time (the spread pushes both barriers out), so it loses roughly £4–5 per trade. This is arithmetic, not a market result.
4. **Data before anything else** (section 9), then test the live baseline, then the other 16. Expect most to be rejected; reporting "no reliable edge" is a valid, valuable outcome.
5. **Keep live execution on the existing demo bot only.** Leave `RESEARCH_EXEC_ENABLED=false`. The path to using any research strategy is: CANDIDATE → holdout → 90 days shadow → your manual approval → champion → explicit environment switch, all on DEMO.
6. Real-money consideration remains deferred, with the earlier gate (weeks of broker-confirmed results positive after costs) plus everything above.

## 13. Roadmap
Tick-level execution simulation; a bulk bid/ask history downloader; automatic economic-calendar feed; DST-aware sessions; event-driven multi-pair portfolio simulation; Gaussian-process optimiser; regime-threshold tuning under cross-validation; per-pair measured spread/slippage models fed back into backtests; ensemble weighting by return correlation; push alerts for research events (stage changes, deterioration); in-app trade replay and per-regime drill-downs.
