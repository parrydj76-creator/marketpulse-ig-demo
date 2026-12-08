'use strict';
// Generates docs/STRATEGIES.md from the live strategy registry so the documentation can never drift from the code.
const fs = require('fs'), path = require('path'); const R = require('../src/strategies');
const DESC = {
  baseline_v2000: 'Benchmark, not one of the 22 competing strategies. Replicates the live paper rule: LONG when EMA9>EMA21 and RSI 52-68 (SHORT mirrored) on 5m, 12-pip stop, 18-pip target, 3-hour exit. RSI is Wilder-14 here (live code uses a 30-bar simple variant), so it is an approximation. Needs a 5m base series.',
  mtf_trend: 'Higher-timeframe trend (EMA fast>slow, price above fast EMA, ADX above a minimum) sets direction; entry is the entry-timeframe close crossing its EMA in that direction.',
  ema_cross_mom: 'Fast/slow EMA crossover confirmed by an RSI band and MACD histogram sign.',
  london_orb: 'First close beyond the 07:00-08:00 UTC range (configurable) before 11:00 UTC, once per day; stop at the opposite side of the range (structure stop).',
  session_momentum: 'After the London (07:00) and/or New York (13:00 UTC) open, trade the direction of the opening move when it exceeds a multiple of ATR.',
  bb_meanrev: 'Fade closes outside the Bollinger Bands when RSI is extreme and ADX shows no trend; target is the middle band.',
  rsi_divergence: 'Price makes a new swing low/high (confirmed k bars later) that RSI does not confirm; entry after confirmation, stop beyond the swing.',
  macd_mom: 'MACD/signal cross with a rising histogram, aligned with a higher-timeframe EMA filter.',
  sr_breakout_retest: 'Pivot-based support/resistance levels; an ATR-confirmed break arms a setup; entry on a rejection candle at the retest; stop beyond the level.',
  atr_breakout: 'First close outside EMA +/- multiple x ATR while ATR is expanding.',
  donchian_breakout: 'Close beyond the prior N-bar high/low with an ADX trend-strength filter.',
  trend_pullback: 'Higher-timeframe trend; entry when RSI recovers from a pullback level and price is back beyond the pullback EMA.',
  stat_meanrev: 'Large z-score of price vs its rolling mean while a variance-ratio test indicates mean reversion; target is a fraction of the reversion to the mean.',
  vol_squeeze: 'Bollinger bandwidth squeeze (low percentile for N bars) then the first close outside the bands.',
  rel_strength: 'Ranks the 8 currencies by lookback return across all loaded pairs; trades the strongest vs weakest. Needs at least 6 pairs loaded.',
  price_action: 'Trade with HH/HL (or LH/LL) market structure on a pin bar or engulfing candle near the last swing.',
  supertrend: 'ATR trailing band (hl2 +/- mult x ATR); signal when the close breaks through the active band and the trend flips; stop is the new band; optional long-EMA filter.',
  rsi2_pullback: 'Connors-style: with the long-term trend (price vs SMA), buy when RSI(2) crosses into oversold (sell when it crosses into overbought); ATR stop, 1R target.',
  tsmom: 'Time-series momentum: trade the sign of the lookback return once it exceeds a threshold in volatility units (ATR x sqrt(lookback)); fires when the condition first becomes true.',
  stoch_trend: 'Stochastic %K crosses %D out of an oversold/overbought zone, only in the direction of a long EMA.',
  ichimoku_tk: 'Tenkan/Kijun cross with price beyond the Ichimoku cloud; the cloud is built from values displaced `kijun` bars into the past, so it is causal.',
  nr7_breakout: 'After the narrowest-range bar of the last N bars, first close beyond its high/low (optional EMA trend filter); stop at the far side of the narrow bar.',
  ensemble: 'Walk-forward ensemble: in each training window the top-K strategies by TRAIN score (never test data) become voters; trades when at least minVotes agree within a window. With fewer than 2 qualifying members it does not trade.',
};
let md = '# Strategy catalogue\n\n_Generated from the strategy registry by `research/scripts/gen-docs.js`. Every strategy shares the same configurable exit block (`exit`: stop mode fixed/ATR/structure, take-profit RR/fixed/signal, trailing none/ATR/pips, break-even in R, max hold minutes) and filter block (`filters`: sessions, max spread pips, regimes, safety), and supports BUY and SELL._\n\n';
md += '| # | id | family | timeframes (entry-HTF, minutes) | entry parameters (defaults) | optimised |\n|---|---|---|---|---|---|\n'; let i = 0;
for (const s of R.LIST) { const entry = Object.entries(s.defaults).filter(([k]) => !['exit', 'filters'].includes(k)).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', '); const tfs = (s.tfs || []).map((t) => (t[0] === 0 ? 'base' : t.join('-'))).join(', ');
  md += `| ${s.family === 'benchmark' ? '0' : ++i} | \`${s.id}\` | ${s.family} | ${tfs} | ${entry} | ${Object.keys(s.space).filter((k) => !k.startsWith('exit.')).join(', ') || '(exits only)'} |\n`; }
md += '\n## Logic\n\n'; for (const s of R.LIST) md += `**${s.name}** (\`${s.id}\`): ${DESC[s.id]}\n\n`;
md += '## Look-ahead protection\n\nEvery strategy decides only on the CLOSE of a decision-timeframe candle using data up to that bar; the order fills on the NEXT bar. Higher-timeframe candles become visible only after their close time. `test/core.test.js` re-runs every strategy on a series with the future removed and requires identical signals (and a mutation check proves the test fails for a strategy that peeks).\n';
fs.writeFileSync(path.join(__dirname, '../../docs/STRATEGIES.md'), md); console.log('wrote docs/STRATEGIES.md', R.LIST.length, 'strategies');
