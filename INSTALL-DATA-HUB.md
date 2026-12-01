# Historical Data Hub — pilot patch
Apply after the readiness patch. Upload files preserving paths, deploy latest commit. No migration beyond existing schema. Keep research execution disabled. Do not run simultaneously with a tournament or IG backfill. External history is not IG history; do not use it as proof of broker execution or profitability. The existing tournament may load all history into RAM; this patch does not change that.

In Render shell, check `command -v xz` (required). Pilot one completed weekday:

```
node research/scripts/data-hub.js --pair EURUSD --from 2025-09-01 --to 2025-09-02 --days 1
node research/scripts/data-hub.js --audit
```

Provider URL, binary layout and availability have not been verified against live Dukascopy; check the resulting OHLC against independent data before expanding. If missing or error, stop and report output. Review provider terms and database quota first. The importer processes one day at a time, caps download/decompression sizes, preserves existing candles, checkpoints successful days and skips them on rerun. Missing days are not checkpointed; use separate date windows to avoid repeatedly retrying closures. A crash before checkpoint can be retried safely. Audit counts all discontinuities, including weekends, not just unexpected gaps. No automatic scheduling, exploratory backtest or tournament memory changes in this pilot. Existing CSV importer remains available. Dashboard: /data-hub.html. If the server does not serve this static path, use shell audit. No holdout reset or execution changes.
