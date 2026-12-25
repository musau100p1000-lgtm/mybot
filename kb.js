'use strict';
// «ПОДКОРКА»: постоянная память бота. Хранит накопленные итоги каждой стратегии за всё время
// (а не только за последние 30 дней): в целом, по режимам рынка (рост, падение, боковик) и по монетам.
// Хранятся только сводные числа, поэтому файл остаётся маленьким. Память лежит в data/state.json.

const emptyAgg = () => ({ n: 0, sum: 0, sq: 0, g: 0, l: 0 });

function addAgg(a, r) {
  a.n += 1; a.sum += r; a.sq += r * r;
  if (r > 0) a.g += r; else a.l -= r;
}

function aggStats(a) {
  if (!a || !a.n) return { n: 0, mean: 0, sd: 0, t: 0, pf: 0 };
  const mean = a.sum / a.n;
  const variance = a.n > 1 ? Math.max(0, (a.sq - a.n * mean * mean) / (a.n - 1)) : 0;
  const sd = Math.sqrt(variance);
  const t = sd > 0 ? mean / (sd / Math.sqrt(a.n)) : 0;
  const pf = a.l > 0 ? a.g / a.l : a.g > 0 ? 99 : 0;
  return { n: a.n, mean, sd, t, pf };
}

function record(kb, name, regime, pair, r) {
  for (const [map, key] of [[kb.s, name], [kb.sr, name + '|' + regime], [kb.sp, name + '|' + pair]]) {
    if (!map[key]) map[key] = emptyAgg();
    addAgg(map[key], r);
  }
}

// Создаёт память при первом запуске (и переносит в неё уже накопленные теневые сделки).
function ensure(state) {
  if (!state.kb) {
    state.kb = { s: {}, sr: {}, sp: {}, log: [] };
    for (const t of (state.shadow && state.shadow.trades) || []) record(state.kb, t.s, t.g || 'na', t.p, t.r);
  }
  return state.kb;
}

function note(kb, text, now) {
  kb.log.push({ t: new Date(now).toISOString().slice(0, 16).replace('T', ' '), text });
  if (kb.log.length > 50) kb.log = kb.log.slice(-50);
}

module.exports = { ensure, record, aggStats, note };
