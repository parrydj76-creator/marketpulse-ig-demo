'use strict';
const { deepMerge } = require('../util');
const LIST = [...require('./trend'), ...require('./breakout'), ...require('./reversion'), ...require('./structure'), ...require('./classic'), ...require('./ensemble')];
const MAP = new Map(LIST.map((s) => [s.id, s]));
const byId = (id) => MAP.get(id);
const ids = () => LIST.map((s) => s.id);
const researchIds = () => LIST.filter((s) => s.family !== 'benchmark').map((s) => s.id);   // the 16 competing strategies (benchmark excluded)
const paramsFor = (id, over) => deepMerge(byId(id).defaults, over || {});
function setPath(o, path, v) { const ks = path.split('.'); const r = JSON.parse(JSON.stringify(o)); let c = r; for (let i = 0; i < ks.length - 1; i++) c = c[ks[i]] = c[ks[i]] || {}; c[ks[ks.length - 1]] = v; return r; }
const getPath = (o, path) => path.split('.').reduce((c, k) => (c == null ? c : c[k]), o);
module.exports = { LIST, byId, ids, researchIds, paramsFor, setPath, getPath };
