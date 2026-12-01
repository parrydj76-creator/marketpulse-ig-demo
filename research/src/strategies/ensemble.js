'use strict';
const { define } = require('./base');
// 16. Adaptive ensemble. Members are chosen by the tournament from strategies that ALREADY passed validation on training data; with no members it never trades.
const ensemble = define({ id: 'ensemble', name: 'Adaptive ensemble (validated members only)', family: 'ensemble', tfs: [[0]],
  defaults: { members: [], window: 3, minVotes: 2, exit: { stopMode: 'fixed', stopPips: 12, rr: 1.5 } },
  space: { window: { type: 'cat', values: [1, 3, 6] }, minVotes: { type: 'cat', values: [2, 3] } },
  setup(ctx, p) {
    const S = ctx.S, n = S.n, T = ctx.tf(S.baseMinutes), reg = require('./index'), votes = new Int8Array(n);
    const members = (p.members || []).map((m) => ({ s: reg.byId(m.id), p: reg.paramsFor(m.id, m.params) })).filter((m) => m.s && m.s.id !== 'ensemble');
    const sigs = members.map((m) => m.s.generate(ctx, m.p).dir), last = members.map(() => -1e9), ldir = members.map(() => 0), total = new Int16Array(n);
    for (let i = 0; i < n; i++) { let t = 0; for (let m = 0; m < members.length; m++) { if (sigs[m][i]) { last[m] = i; ldir[m] = sigs[m][i]; } if (i - last[m] < p.window) t += ldir[m]; } total[i] = t; }
    for (let i = 1; i < n; i++) { if (total[i] >= p.minVotes && total[i - 1] < p.minVotes) votes[i] = 1; else if (total[i] <= -p.minVotes && total[i - 1] > -p.minVotes) votes[i] = -1; }
    return { T, onClose: (k, i) => (votes[i] ? { dir: votes[i] } : null) };
  } });
module.exports = [ensemble];
