'use strict';
// «Самообучение»: раз в неделю бот разбирает свои сделки и пишет отчёт.
// Он может предложить (или, если включено auto_apply, сам применить) небольшую
// поправку порога RSI — но только в безопасных границах из config.json.

function summarize(list) {
  const n = list.length;
  const wins = list.filter((t) => t.profit_usd > 0).length;
  const total = list.reduce((s, t) => s + t.profit_usd, 0);
  const avgPct = n ? list.reduce((s, t) => s + t.profit_pct, 0) / n : 0;
  return { n, wins, winRate: n ? (wins / n) * 100 : 0, total, avgPct };
}

function analyze(trades, cfg, currentOversold) {
  const L = cfg.learning;
  if (trades.length < L.min_trades) {
    return {
      ready: false,
      suggestion: null,
      text: `🧠 Недельный разбор: пока мало сделок (${trades.length} из ${L.min_trades}). Продолжаю копить данные, параметры не трогаю.`,
    };
  }

  const all = summarize(trades);
  const cut = currentOversold - 5;
  const deep = summarize(trades.filter((t) => t.entry_rsi < cut));
  const shallow = summarize(trades.filter((t) => t.entry_rsi >= cut));
  const byReason = {};
  for (const t of trades) byReason[t.reason] = (byReason[t.reason] || 0) + 1;

  let suggestion = null;
  let why = 'Явного преимущества у какого-либо порога нет — оставляю как есть.';
  if (deep.n >= 8 && shallow.n >= 8) {
    if (deep.avgPct - shallow.avgPct > 0.2 && currentOversold - L.step >= L.min_oversold) {
      suggestion = currentOversold - L.step;
      why = `Глубокие просадки (RSI < ${cut}) давали больше (${deep.avgPct.toFixed(2)}% против ${shallow.avgPct.toFixed(2)}%). Предлагаю порог ${suggestion}.`;
    } else if (shallow.avgPct - deep.avgPct > 0.2 && currentOversold + L.step <= L.max_oversold) {
      suggestion = currentOversold + L.step;
      why = `Неглубокие просадки давали больше (${shallow.avgPct.toFixed(2)}% против ${deep.avgPct.toFixed(2)}%). Предлагаю порог ${suggestion}.`;
    }
  }

  let verdict;
  if (all.total <= 0) verdict = '⛔ Итог в минусе. О реальных деньгах речи быть не должно.';
  else if (all.n < 100) verdict = '🟡 Итог в плюсе, но сделок меньше 100 — это может быть простая случайность.';
  else verdict = '🟢 Итог в плюсе на большой выборке. Всё равно сначала продолжайте виртуальный режим ещё некоторое время.';

  const text = [
    '🧠 НЕДЕЛЬНЫЙ РАЗБОР',
    `Сделок всего: ${all.n}, выигрышных: ${all.wins} (${all.winRate.toFixed(1)}%)`,
    `Итог: ${all.total.toFixed(2)}, в среднем на сделку: ${all.avgPct.toFixed(2)}%`,
    `Выходы: ${Object.entries(byReason).map(([k, v]) => `${k}=${v}`).join(', ')}`,
    why,
    verdict,
    'Важно: это подсказка по небольшой выборке, а не доказательство.',
  ].join('\n');

  return { ready: true, suggestion, text, stats: { all, deep, shallow } };
}

module.exports = { analyze, summarize };
