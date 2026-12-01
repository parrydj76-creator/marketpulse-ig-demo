# Research readiness patch
Copy the included research/src and public files over the matching paths in your existing repository. Commit and deploy. No database migration or holdout reset. Existing execution code is unchanged.
Overview now shows a conservative data sufficiency estimate. The tournament API rejects requests that cannot possibly have enough eligible bars. This is not a full gap audit. Existing completed jobs remain unchanged.
The existing CSV importer already supports bid/ask CSV. On a machine with the repository, dependencies, CSV and DATABASE_URL configured, run:
node research/scripts/import-csv.js --file EURUSD.csv --pair EURUSD --format bidask --base 15
Check research/src/csv.js for exact input format. Import only older non-overlapping data to avoid replacing existing candles. Do not expose database credentials. Preserve the June 2026 holdout. The patch does not fetch external data, schedule backfills or implement exploratory testing.
