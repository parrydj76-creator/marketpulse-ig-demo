'use strict';
// Verify IG's historical price API on your DEMO account BEFORE relying on the backfill. Prints the raw response shape and the remaining weekly allowance.
//   IG_API_KEY=.. IG_USERNAME=.. IG_PASSWORD=.. IG_DEMO_ACCOUNT_ID=.. node research/scripts/ig-history-probe.js [EURUSD] [15]
const { assertDemoConfig } = require('../../ig-exec/src/ig/guard'); const { IgClient } = require('../../ig-exec/src/ig/igClient'); const { PAIRS } = require('../src/candles'); const { RES, toRow } = require('../src/ig-history');
(async () => { assertDemoConfig(process.env); const pair = process.argv[2] || 'EURUSD', base = Number(process.argv[3]) || 15; const ig = new IgClient({ baseUrl: 'https://demo-api.ig.com/gateway/deal', apiKey: process.env.IG_API_KEY, identifier: process.env.IG_USERNAME, password: process.env.IG_PASSWORD, accountId: process.env.IG_DEMO_ACCOUNT_ID }); await ig.login();
  const to = new Date(Date.now() - 3600e3).toISOString().slice(0, 19), from = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 19);
  const r = await ig.request('GET', `/prices/${PAIRS[pair].epic}?resolution=${RES[base]}&from=${from}&to=${to}&pageSize=5&pageNumber=1`, { version: 3 });
  console.log('allowance:', JSON.stringify(r.metadata && r.metadata.allowance), '\npaging:', JSON.stringify(r.metadata && r.metadata.pageData), '\nfirst raw candle:\n' + JSON.stringify((r.prices || [])[0], null, 2), '\nparsed:', JSON.stringify(toRow((r.prices || [])[0])));
  console.log('\nIf "parsed" is null or the dates look wrong, send me this output: src/ig-history.js needs adjusting.'); })().catch((e) => { console.error('FAILED:', e.message, e.body ? JSON.stringify(e.body) : ''); process.exit(1); });
