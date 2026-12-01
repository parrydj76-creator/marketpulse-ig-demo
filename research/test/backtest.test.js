'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { seriesFromRows, pipValueGbp } = require('../src/candles');
const { Sim, makeFx, nights } = require('../src/backtest');
const { computeMetrics, scaleToBrokerMin, groupMetrics } = require('../src/metrics');
const PIP = 1e-4, MON10 = Date.UTC(2026, 10, 2, 10, 0);               // Monday 2 Nov 2026 10:00 UTC
// bars: [open, high, low, close] in MID prices; per-bar spread (pips) optional as 5th element
function mk(bars, { spread = 1, start = MON10, base = 15, skip = [] } = {}) {
  const rows = []; bars.forEach((b, i) => { if (skip.includes(i)) return; const s = (b[4] ?? spread) * PIP / 2;
    rows.push({ ts: start + i * base * 60000, bo: b[0] - s, bh: b[1] - s, bl: b[2] - s, bc: b[3] - s, ao: b[0] + s, ah: b[1] + s, al: b[2] + s, ac: b[3] + s }); });
  return seriesFromRows(rows, base, 'EURUSD', 'TEST');
}
const flat = (p = 1.1) => [p, p, p, p];
const run = (S, sigs, cfg = {}, ex = {}, filters = {}) => { const sim = new Sim({ gbpusdFallback: 1.3, ...cfg }, S, { fx: makeFx(S, null, 1.3), ex, filters }); for (let i = 0; i < S.n; i++) sim.step(S, i, sigs[i] || null); return sim; };
const BUY = (stop = 12, tp = 18) => ({ dir: 1, stopPips: stop, tpPips: tp, atrPips: 10 }), SELL = (stop = 12, tp = 18) => ({ dir: -1, stopPips: stop, tpPips: tp, atrPips: 10 });
const up = (pips) => 1.1 + pips * PIP;

test('BUY fills at next bar open ASK + slippage; target exit pays exactly tpPips; sized to GBP 25 risk', () => {
  const S = mk([flat(), flat(), flat(), [1.1, up(22), 1.1, up(10)], flat()]), sim = run(S, { 1: BUY() }), t = sim.trades[0];
  assert.equal(sim.trades.length, 1); assert.equal(t.reason, 'TARGET'); assert.equal(t.i0, 2);
  assert.ok(Math.abs(t.entry - (1.1 + 0.5 * PIP + 0.2 * PIP)) < 1e-12, 'ask (half spread) + 0.2 pip slippage');
  assert.ok(Math.abs(t.pips - 18) < 1e-6);
  const pg = pipValueGbp('EURUSD', 1.1, 1.3); assert.equal(t.size, 0.27); assert.ok(Math.abs(t.pnlGbp - 18 * 0.27 * pg) < 1e-6); assert.ok(t.riskGbp <= 25 && t.riskGbp > 24);
});
test('stop-out costs stop + slippage; if stop and target are both inside one bar the STOP is assumed first', () => {
  const stop = run(mk([flat(), flat(), flat(), [1.1, 1.1, up(-15), up(-10)], flat()]), { 1: BUY() }).trades[0];
  assert.equal(stop.reason, 'STOP'); assert.ok(Math.abs(stop.pips - -12.2) < 1e-6);
  const both = run(mk([flat(), flat(), flat(), [1.1, up(25), up(-25), 1.1], flat()]), { 1: BUY() }).trades[0]; assert.equal(both.reason, 'STOP');
});
test('gap through the stop fills at the gapped open (worse than the stop), never at the stop', () => {
  const t = run(mk([flat(), flat(), flat(), [up(-30), up(-30), up(-30), up(-30)], flat()]), { 1: BUY() }).trades[0];
  assert.equal(t.reason, 'STOP'); assert.ok(t.pips < -30 && t.pips > -32, 'pips ' + t.pips);
});
test('SELL side mirrors: fills at BID - slippage; target when ASK low reaches it', () => {
  const t = run(mk([flat(), flat(), flat(), [1.1, 1.1, up(-22), up(-10)], flat()]), { 1: SELL() }).trades[0];
  assert.ok(Math.abs(t.entry - (1.1 - 0.5 * PIP - 0.2 * PIP)) < 1e-12); assert.equal(t.reason, 'TARGET'); assert.ok(Math.abs(t.pips - 18) < 1e-6);
});
test('spread stress (x2) widens entry cost; execution delay of 2 bars is honoured', () => {
  const S = mk([flat(), flat(), flat(), flat(), flat(), [1.1, up(40), 1.1, 1.1]]), at = (sim) => sim.pos || sim.trades[0];
  assert.ok(Math.abs(at(run(S, { 1: BUY() }, { spreadMult: 1 })).entry - (1.1 + 0.5 * PIP + 0.2 * PIP)) < 1e-12);
  assert.ok(Math.abs(at(run(S, { 1: BUY() }, { spreadMult: 2 })).entry - (1.1 + 1.0 * PIP + 0.2 * PIP)) < 1e-12, 'half-spread doubles under x2 stress');
  const d2 = at(run(S, { 1: BUY() }, { delayBars: 2 })); assert.equal(d2.e ?? d2.i0, 3);
});
test('broker-minimum sizing exceeds the GBP 25 risk target (the real IG constraint) and scaleToBrokerMin matches a direct run', () => {
  const S = mk([flat(), flat(), flat(), [1.1, up(22), 1.1, up(10)], flat()]);
  const ideal = run(S, { 1: BUY() }).trades[0], bm = run(S, { 1: BUY() }, { sizingMode: 'broker_min' }).trades[0];
  assert.equal(bm.size, 1); assert.ok(bm.riskGbp > 90 && bm.riskGbp < 95, 'risk ' + bm.riskGbp);
  assert.ok(Math.abs(scaleToBrokerMin([ideal])[0].pnlGbp - bm.pnlGbp) < 1e-9, 'P&L is linear in size');
});
test('daily trade cap, daily loss cap, spread filter, and data-gap guard each skip with a reason', () => {
  const stopBar = [1.1, 1.1, up(-30), up(-20)], bars = [flat(), flat(), flat(), stopBar, flat(), flat(), flat(), flat(), flat(), stopBar, flat()];
  let sim = run(mk(bars), { 1: BUY(), 6: BUY() }, { maxTradesPerDay: 1 }); assert.equal(sim.trades.length, 1); assert.equal(sim.skips.DAILY_TRADES, 1);
  sim = run(mk(bars), { 1: BUY(), 6: BUY() }, { maxDailyLossGbp: 5 }); assert.equal(sim.skips.DAILY_LOSS, 1);
  sim = run(mk([flat(), [1.1, 1.1, 1.1, 1.1, 3], flat(), flat()]), { 1: BUY() }); assert.equal(sim.skips.SPREAD, 1); assert.equal(sim.trades.length + (sim.pos ? 1 : 0), 0);
  sim = run(mk([flat(), flat(), flat(), flat(), flat(), flat()], { skip: [2, 3, 4] }), { 1: BUY() }); assert.equal(sim.skips.DATA_GAP, 1);
  sim = run(mk([flat(), flat(), flat(), flat()]), { 1: BUY(), 2: BUY() }); assert.equal(sim.skips.POSITION_OPEN, 1);
});
test('trailing stop and break-even move at the END of a bar (no look-ahead into the same bar)', () => {
  // entry 1.1+0.7p; a 10-pip trail tightens the stop immediately. Bar 3 spikes +30 then dips to +5: the stop trailed to ~+19.5p only AFTER bar 3, so bar 3 must not stop out.
  const S = mk([flat(), flat(), flat(), [1.1, up(30), up(5), up(20)], [up(24), up(24), up(10), up(12)], flat()]);
  const t = run(S, { 1: BUY(12, 0) }, {}, { trail: { mode: 'pips', pips: 10 } }).trades[0];
  assert.ok(t, 'should exit on bar 4'); assert.equal(t.i1, 4, 'bar 3 dip must not hit a stop that was only trailed after bar 3'); assert.equal(t.reason, 'TRAIL'); assert.ok(t.pips > 15 && t.pips < 20, 'locked in profit, pips ' + t.pips);
  // break-even: after +13.8p favourable move the stop moves to entry; the later exit costs only the spread+slippage
  const be = run(mk([flat(), flat(), flat(), [1.1, up(15), up(2), up(3)], [1.1, 1.1, up(-2), up(-2)], flat()]), { 1: BUY() }, {}, { breakEvenR: 1 }).trades[0];
  assert.equal(be.reason, 'BREAKEVEN'); assert.ok(be.pips > -2.5 && be.pips < 0, 'pips ' + be.pips);
});
test('time exit, and overnight financing (Wednesday 22:00 UTC rollover = 3 nights)', () => {
  const t = run(mk([flat(), flat(), flat(), flat(), flat(), flat(), flat(), flat()]), { 1: BUY(30, 0) }, {}, { maxHoldMinutes: 60 }).trades[0]; assert.equal(t.reason, 'TIME');
  assert.equal(nights(Date.UTC(2026, 10, 4, 21), Date.UTC(2026, 10, 5, 1)), 3); assert.equal(nights(Date.UTC(2026, 10, 3, 21), Date.UTC(2026, 10, 4, 1)), 1); assert.equal(nights(Date.UTC(2026, 10, 3, 23), Date.UTC(2026, 10, 4, 1)), 0);
  // size 0.10, notional = 0.10 x 100,000 x (1.10/1.30) = GBP 8,461; 3% p.a. x 3 nights = GBP 2.09
  const wed = Date.UTC(2026, 10, 4, 20, 0), sim = run(mk(Array.from({ length: 20 }, () => flat()), { start: wed }), { 1: BUY(30, 0) }, {}, { maxHoldMinutes: 240 }), f = sim.trades[0].finGbp;
  assert.ok(Math.abs(f - 2.086) < 0.05, 'expected ~GBP 2.09 financing, got ' + f);
  const mon = sim.constructor && run(mk(Array.from({ length: 20 }, () => flat()), { start: Date.UTC(2026, 10, 2, 20, 0) }), { 1: BUY(30, 0) }, {}, { maxHoldMinutes: 240 }).trades[0]; assert.ok(Math.abs(mon.finGbp - 2.086 / 3) < 0.03, 'Monday rollover is 1 night');
});
test('metrics: profit factor, drawdown, streaks and monthly consistency on a known trade list', () => {
  const mkT = (p, day) => ({ pnlGbp: p, r: p / 91, t1: Date.UTC(2026, 0, day), spreadPips: 1, finGbp: 0, riskGbp: 91 }), m = computeMetrics([135, -91, -91, 135, -91].map((p, i) => mkT(p, i + 5)), { capital: 10000 });
  assert.equal(m.n, 5); assert.equal(m.net, -3); assert.ok(Math.abs(m.profitFactor - 270 / 273) < 0.01); assert.equal(m.maxDDGbp, 182); assert.equal(m.maxDDPct, 1.82); assert.equal(m.maxConsecLosses, 2);
  assert.equal(m.winRate, 0.4); assert.equal(m.monthlyConsistency, 0); assert.equal(m.expectancyGbp, -0.6);
  const g = groupMetrics([{ pnlGbp: 10, r: 1, regime: 'A' }, { pnlGbp: -5, r: -0.5, regime: 'A' }, { pnlGbp: 7, r: 1, regime: 'B' }], (t) => t.regime); assert.equal(g.A.n, 2); assert.equal(g.A.net, 5); assert.equal(g.B.winRate, 1);
});
