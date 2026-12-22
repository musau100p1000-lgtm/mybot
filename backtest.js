'use strict';
// ПРОВЕРКА СТРАТЕГИЙ НА ИСТОРИИ. Бот прогоняет каждую стратегию по последним ~30 дням
// каждой пары (с комиссиями и проскальзыванием) и допускает к торговле только те,
// у которых есть положительное «математическое ожидание» и на старой, и на свежей части истории.

const { STRATEGIES } = require('./strategies');

function makeTrade(pos, xp, exitTime, reason, fee, slip) {
  const exitFill = xp * (1 - slip);
  const ret = (1 - fee) * (1 - fee) * (exitFill / pos.ep) - 1;
  return { entry_time: pos.t, exit_time: exitTime, reason, net_pct: ret * 100 };
}

// Прогон одной стратегии по одной паре. Возвращает список сделок.
function simulate(x, name, cfg) {
  const S = STRATEGIES[name];
  const fee = cfg.trading.fee_pct / 100;
  const slip = cfg.trading.slippage_pct / 100;
  const trades = [];
  let pos = null;
  for (let i = 1; i < x.n; i++) {
    if (pos) {
      let xp = null;
      let reason = null;
      if (x.low[i] <= pos.sl) { xp = pos.sl; reason = 'stop_loss'; }
      else if (x.high[i] >= pos.tp) { xp = pos.tp; reason = 'take_profit'; }
      else if (S.exit(x, i)) { xp = x.close[i]; reason = 'signal_exit'; }
      else if (i - pos.i >= S.max_hold) { xp = x.close[i]; reason = 'time_exit'; }
      if (xp !== null) {
        trades.push(makeTrade(pos, xp, x.time[i], reason, fee, slip));
        pos = null;
      }
    }
    if (!pos && S.signal(x, i)) {
      const ep = x.close[i] * (1 + slip);
      const a = x.atr[i];
      const sl = ep - S.sl_atr * a;
      if (sl > 0) pos = { i, ep, sl, tp: ep + S.tp_atr * a, t: x.time[i] };
    }
  }
  return trades;
}

function stats(trades) {
  const n = trades.length;
  if (!n) return { n: 0, mean: 0, sd: 0, t: 0, winRate: 0, pf: 0, total: 0 };
  const r = trades.map((t) => t.net_pct);
  const mean = r.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const t = sd > 0 ? mean / (sd / Math.sqrt(n)) : 0;
  const gains = r.filter((v) => v > 0).reduce((a, b) => a + b, 0);
  const losses = -r.filter((v) => v < 0).reduce((a, b) => a + b, 0);
  const pf = losses > 0 ? gains / losses : gains > 0 ? 99 : 0;
  return { n, mean, sd, t, winRate: (r.filter((v) => v > 0).length / n) * 100, pf, total: r.reduce((a, b) => a + b, 0) };
}

// prepared = { пара: подготовленные индикаторы }
function evaluateAll(prepared, cfg, names) {
  const S = cfg.selection;
  const out = {};
  for (const name of names) {
    let all = [];
    for (const pair of Object.keys(prepared)) {
      all = all.concat(simulate(prepared[pair], name, cfg).map((t) => ({ ...t, pair })));
    }
    all.sort((a, b) => a.exit_time - b.exit_time);
    const nVal = Math.round(all.length * S.validation_share);
    const val = nVal > 0 ? all.slice(-nVal) : [];
    const s = stats(all);
    const sv = stats(val);
    const approved = s.n >= S.min_trades && s.mean >= S.min_expectancy_pct && s.pf >= S.min_profit_factor
      && s.t >= S.min_t_stat && sv.n >= S.min_validation_trades && (S.min_validation_trades === 0 || sv.mean > 0);
    out[name] = {
      label: STRATEGIES[name].label, n: s.n, mean: s.mean, pf: s.pf, t: s.t, winRate: s.winRate,
      valN: sv.n, valMean: sv.mean, approved, score: s.t,
    };
  }
  return out;
}

module.exports = { simulate, stats, evaluateAll };
