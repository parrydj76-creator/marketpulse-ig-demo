# Installing the upgrade (GitHub)

This package adds the research platform and everything built before it. **No new npm dependencies** (it uses `pg` and `web-push`, already in your package.json).

## Steps (GitHub website)
1. Unzip `marketpulse-upgrade.zip` on your computer. You will see: `research/`, `ig-exec/`, `docs/`, `public/`, `server.js`, `execution-v2000.js`, `render.env.example`, `IG-EXEC-RUNBOOK.md`, `INSTALL-UPGRADE.md`.
2. In your repo: **Add file -> Upload files**. Drag in the whole **`research`**, **`ig-exec`** and **`docs`** folders, plus `server.js`, `execution-v2000.js`, `IG-EXEC-RUNBOOK.md`, and the **`public`** folder (it only adds/replaces `research.html`, `ig-exec.html`, `ig-report.html` and `sw.js`; your other pages are untouched).
3. Commit directly to `main`. Render redeploys.
   (A deploy resets the paper engine's 2.5-hour warm-up; deploy when no trade is due.)

## Files that REPLACE existing ones (all else is new)
`server.js` (adds research + execution hooks and the `tradingCycle` guard), `execution-v2000.js` (adds signal context fields only; signals unchanged), `public/sw.js` (per-alert tags). `render.env.example` is documentation only.

## Render environment (Settings -> Environment)
Already set and reused: `DATABASE_URL`, `ADMIN_TOKEN`, `IG_*`, the `IG_EXEC_*` and `VAPID_*` variables.
Add for research (see `render.env.example`):
```
RESEARCH_ENABLED=true
RESEARCH_EXEC_ENABLED=false      # keep false
RESEARCH_MAX_DD_PCT=10
RESEARCH_MC_DD_PROB=0.5
```

## After deploy
1. Open `https://<your-app>.onrender.com/research.html`, enter ADMIN_TOKEN. The Overview tab lists what is missing (it will say no data yet: expected).
2. Render Shell: `node research/scripts/ig-history-probe.js` and send me the output.
3. Import bid/ask history (docs/RESEARCH-PLATFORM.md section 9), then run the baseline test: `DATABASE_URL=<external url> node research/scripts/run-local.js --pairs EURUSD --base 5 --strategies baseline_v2000`.

## Rollback
Set `RESEARCH_ENABLED=false` (the app behaves as before; `/api/research` answers 503). Nothing here changes your existing endpoints or the IG execution safeguards.

## Verify the package (optional, on your computer with Node 20+)
`cd research && npm test` (56 tests), `cd ../ig-exec && NODE_ENV=test node --test test/engine.test.js test/obs.test.js` (30 tests).
