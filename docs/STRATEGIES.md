# Strategy catalogue

_Generated from the strategy registry by `research/scripts/gen-docs.js`. Every strategy shares the same configurable exit block (`exit`: stop mode fixed/ATR/structure, take-profit RR/fixed/signal, trailing none/ATR/pips, break-even in R, max hold minutes) and filter block (`filters`: sessions, max spread pips, regimes, safety), and supports BUY and SELL._

| # | id | family | timeframes (entry-HTF, minutes) | entry parameters (defaults) | optimised |
|---|---|---|---|---|---|
| 0 | `baseline_v2000` | benchmark | 5 | tf=5, emaFast=9, emaSlow=21, rsiLen=14, rsiLoL=52, rsiHiL=68, rsiLoS=32, rsiHiS=48 | (exits only) |
| 1 | `mtf_trend` | trend | 15-240, 30-240, 60-1440 | tf=15, htf=240, emaFast=50, emaSlow=200, adxMin=20, entryEma=20 | emaFast, emaSlow, adxMin, entryEma |
| 2 | `ema_cross_mom` | trend | 15, 30, 60 | tf=15, fast=9, slow=21, rsiLen=14, rsiMin=50, rsiMax=70, macdConfirm=true | fast, slow, rsiMin, rsiMax, macdConfirm |
| 3 | `macd_mom` | momentum | 15-240, 30-240, 60-1440 | tf=15, htf=240, fast=12, slow=26, sig=9, htfEma=100, zeroSide="any" | fast, slow, sig, htfEma, zeroSide |
| 4 | `trend_pullback` | trend | 15-60, 30-240, 60-240 | tf=15, htf=60, trendFast=20, trendSlow=50, pullEma=20, rsiLen=14, rsiPull=40, adxMin=18 | trendFast, trendSlow, pullEma, rsiPull, adxMin |
| 5 | `london_orb` | session | base | startHour=7, rangeMinutes=60, endHour=11, bufferPips=1, maxRangePips=30 | rangeMinutes, bufferPips, endHour, maxRangePips |
| 6 | `session_momentum` | session | base | starts=[7,13], measureMinutes=30, minMoveAtr=1, adxMin=0 | measureMinutes, minMoveAtr, starts |
| 7 | `sr_breakout_retest` | structure | 30, 60 | tf=30, pivotK=4, breakAtr=0.3, tolAtr=0.3, retestBars=12 | pivotK, breakAtr, tolAtr, retestBars |
| 8 | `atr_breakout` | volatility | 15, 30, 60 | tf=15, emaLen=20, atrLen=14, mult=1.5 | emaLen, atrLen, mult |
| 9 | `donchian_breakout` | breakout | 30, 60, 240 | tf=60, len=20, adxMin=15 | len, adxMin |
| 10 | `vol_squeeze` | volatility | 30, 60 | tf=30, bbLen=20, bbK=2, squeezePct=0.2, minBars=6, armBars=10, window=200 | bbLen, bbK, squeezePct, minBars |
| 11 | `bb_meanrev` | mean_reversion | 15, 30, 60 | tf=15, len=20, k=2, rsiLen=14, rsiLo=30, rsiHi=70, adxMax=22 | len, k, rsiLo, adxMax |
| 12 | `rsi_divergence` | mean_reversion | 30, 60, 240 | tf=60, rsiLen=14, pivotK=3, maxLookback=40, minDiff=3 | rsiLen, pivotK, maxLookback, minDiff |
| 13 | `stat_meanrev` | mean_reversion | 30, 60 | tf=30, len=60, z=2.2, q=4, vrWin=120, vrMax=0.9, exitFrac=0.7 | len, z, vrMax, exitFrac |
| 14 | `rel_strength` | cross_sectional | 60, 240 | tf=60, lookback=24, topN=2, minCcy=6, minGap=0.002 | lookback, topN, minGap |
| 15 | `price_action` | structure | 60, 240 | tf=60, pivotK=3, pinRatio=2, nearAtr=0.5 | pivotK, pinRatio, nearAtr |
| 16 | `supertrend` | trend | 15, 30, 60, 240 | tf=30, atrLen=10, mult=3, filterEma=0 | atrLen, mult, filterEma |
| 17 | `rsi2_pullback` | mean_reversion | 15, 30, 60, 240 | tf=60, rsiLen=2, lo=10, trendSma=200 | rsiLen, lo, trendSma |
| 18 | `tsmom` | momentum | 60, 240, 1440 | tf=240, lookback=30, minZ=1 | lookback, minZ |
| 19 | `stoch_trend` | trend | 15, 30, 60 | tf=30, kLen=14, dLen=3, os=25, trendEma=100 | kLen, os, trendEma |
| 20 | `ichimoku_tk` | trend | 30, 60, 240 | tf=60, tenkan=9, kijun=26 | tenkan, kijun |
| 21 | `nr7_breakout` | volatility | 15, 30, 60, 240 | tf=60, nr=7, bufferPips=0.5, trendEma=50 | nr, bufferPips, trendEma |
| 22 | `ensemble` | ensemble | base | members=[], window=3, minVotes=2 | window, minVotes |

## Logic

**Benchmark: live paper rule** (`baseline_v2000`): Benchmark, not one of the 22 competing strategies. Replicates the live paper rule: LONG when EMA9>EMA21 and RSI 52-68 (SHORT mirrored) on 5m, 12-pip stop, 18-pip target, 3-hour exit. RSI is Wilder-14 here (live code uses a 30-bar simple variant), so it is an approximation. Needs a 5m base series.

**Multi-timeframe trend following** (`mtf_trend`): Higher-timeframe trend (EMA fast>slow, price above fast EMA, ADX above a minimum) sets direction; entry is the entry-timeframe close crossing its EMA in that direction.

**EMA crossover + momentum confirmation** (`ema_cross_mom`): Fast/slow EMA crossover confirmed by an RSI band and MACD histogram sign.

**MACD momentum** (`macd_mom`): MACD/signal cross with a rising histogram, aligned with a higher-timeframe EMA filter.

**Trend pullback continuation** (`trend_pullback`): Higher-timeframe trend; entry when RSI recovers from a pullback level and price is back beyond the pullback EMA.

**London opening range breakout** (`london_orb`): First close beyond the 07:00-08:00 UTC range (configurable) before 11:00 UTC, once per day; stop at the opposite side of the range (structure stop).

**London & NY session momentum** (`session_momentum`): After the London (07:00) and/or New York (13:00 UTC) open, trade the direction of the opening move when it exceeds a multiple of ATR.

**S/R breakout and retest** (`sr_breakout_retest`): Pivot-based support/resistance levels; an ATR-confirmed break arms a setup; entry on a rejection candle at the retest; stop beyond the level.

**ATR volatility breakout** (`atr_breakout`): First close outside EMA +/- multiple x ATR while ATR is expanding.

**Donchian channel breakout** (`donchian_breakout`): Close beyond the prior N-bar high/low with an ADX trend-strength filter.

**Volatility compression and expansion** (`vol_squeeze`): Bollinger bandwidth squeeze (low percentile for N bars) then the first close outside the bands.

**Bollinger Band mean reversion** (`bb_meanrev`): Fade closes outside the Bollinger Bands when RSI is extreme and ADX shows no trend; target is the middle band.

**RSI divergence** (`rsi_divergence`): Price makes a new swing low/high (confirmed k bars later) that RSI does not confirm; entry after confirmation, stop beyond the swing.

**Statistical mean reversion** (`stat_meanrev`): Large z-score of price vs its rolling mean while a variance-ratio test indicates mean reversion; target is a fraction of the reversion to the mean.

**Multi-currency relative strength** (`rel_strength`): Ranks the 8 currencies by lookback return across all loaded pairs; trades the strongest vs weakest. Needs at least 6 pairs loaded.

**Market structure and price action** (`price_action`): Trade with HH/HL (or LH/LL) market structure on a pin bar or engulfing candle near the last swing.

**Supertrend flip** (`supertrend`): ATR trailing band (hl2 +/- mult x ATR); signal when the close breaks through the active band and the trend flips; stop is the new band; optional long-EMA filter.

**RSI(2) pullback in trend** (`rsi2_pullback`): Connors-style: with the long-term trend (price vs SMA), buy when RSI(2) crosses into oversold (sell when it crosses into overbought); ATR stop, 1R target.

**Time-series momentum** (`tsmom`): Time-series momentum: trade the sign of the lookback return once it exceeds a threshold in volatility units (ATR x sqrt(lookback)); fires when the condition first becomes true.

**Stochastic cross with trend filter** (`stoch_trend`): Stochastic %K crosses %D out of an oversold/overbought zone, only in the direction of a long EMA.

**Ichimoku TK cross + cloud** (`ichimoku_tk`): Tenkan/Kijun cross with price beyond the Ichimoku cloud; the cloud is built from values displaced `kijun` bars into the past, so it is causal.

**NR7 narrow-range breakout** (`nr7_breakout`): After the narrowest-range bar of the last N bars, first close beyond its high/low (optional EMA trend filter); stop at the far side of the narrow bar.

**Adaptive ensemble (validated members only)** (`ensemble`): Walk-forward ensemble: in each training window the top-K strategies by TRAIN score (never test data) become voters; trades when at least minVotes agree within a window. With fewer than 2 qualifying members it does not trade.

## Look-ahead protection

Every strategy decides only on the CLOSE of a decision-timeframe candle using data up to that bar; the order fills on the NEXT bar. Higher-timeframe candles become visible only after their close time. `test/core.test.js` re-runs every strategy on a series with the future removed and requires identical signals (and a mutation check proves the test fails for a strategy that peeks).
