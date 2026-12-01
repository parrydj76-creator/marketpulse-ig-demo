'use strict';
// How likely is a drawdown beyond X% of capital, for a strategy with a GIVEN win rate, at IG minimum size?  Pure arithmetic: no market data involved.
//   node research/scripts/drawdown-odds.js
// Payoffs from the observed IG DEMO instrument: 1.0 size = ~GBP 7.68/pip; 12-pip stop = -GBP 92 (about -94 with slippage); 18-pip target = +GBP 138.
const { mulberry32 } = require('../src/util');
const WIN = 138, LOSS = -94, CAP = 10000, RUNS = 20000, rng = mulberry32(2026);
const dd = (n, p) => { let eq = 0, pk = 0, m = 0; for (let i = 0; i < n; i++) { eq += rng() < p ? WIN : LOSS; if (eq > pk) pk = eq; if (pk - eq > m) m = pk - eq; } return m; };
console.log(`Win +£${WIN}, loss £${-LOSS} (at IG minimum size 1.0). Break-even win rate = ${(100 * -LOSS / (WIN - LOSS)).toFixed(1)}%. Capital £${CAP}.\n`);
console.log('win rate  expectancy/trade   P(maxDD>5%) at n=100 / 250 / 500   P(maxDD>10%) at n=100 / 250 / 500   median maxDD% at n=500');
for (const p of [0.40, 0.45, 0.50, 0.55, 0.60]) { const row = {}; for (const n of [100, 250, 500]) { const d = Array.from({ length: RUNS }, () => dd(n, p)); row[n] = { p5: d.filter((x) => x > CAP * 0.05).length / RUNS, p10: d.filter((x) => x > CAP * 0.10).length / RUNS, med: d.sort((a, b) => a - b)[RUNS >> 1] / CAP * 100 }; }
  const e = p * WIN + (1 - p) * LOSS, f = (k) => [100, 250, 500].map((n) => (row[n][k] * 100).toFixed(0).padStart(3) + '%').join(' / ');
  console.log(`${(p * 100).toFixed(0)}%      £${e.toFixed(1).padStart(6)}        ${f('p5')}                     ${f('p10')}                      ${row[500].med.toFixed(1)}%`); }
