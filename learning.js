'use strict';
// ОБУЧЕНИЕ. Бот учится двумя способами:
//  1) Каждый час заново проверяет все стратегии на свежей истории и допускает только прошедшие проверку.
//  2) Следит за реальными (виртуальными) результатами каждой стратегии и отключает ту, что стабильно
//     проигрывает. Раз в неделю присылает отчёт с цифрами.

const { STRATEGIES } = require('./strategies');
const { stats } = require('./backtest');

const f = (x, d = 2) => Number(x).toFixed(d);
const sign = (x) => (x >= 0 ? '+' : '') + f(x);

function bucket(trades, keyFn) {
  const groups = {};
  for (const t of trades) {
    const k = keyFn(t);
    if (k == null) continue;
    (groups[k] = groups[k] || []).push(t);
  }
  return Object.entries(groups).map(([k, list]) => ({ k, ...stats(list) }));
}

function buildReport(state, cfg, eq, benchPct) {
  const names = cfg.strategies_enabled || Object.keys(STRATEGIES);
  const start = cfg.trading.start_capital;
  const lines = ['🧠 НЕДЕЛЬНЫЙ РАЗБОР'];
  lines.push(`Счёт: ${f(eq)} (${sign(((eq - start) / start) * 100)}%). Просто держать корзину монет: ${sign(benchPct)}%.`);
  const table = state.eval ? state.eval.table : {};
  lines.push('', 'Стратегии (история ~30 дней → живые виртуальные сделки):');
  for (const name of names) {
    const e = table[name];
    const live = stats(state.trades.filter((t) => t.strategy === name));
    const susp = state.suspended && state.suspended[name] > Date.now() ? ', ОТКЛЮЧЕНА за убытки' : '';
    if (!e) { lines.push(`• ${STRATEGIES[name].label}: нет данных`); continue; }
    const by = e.approved ? ({ history: ' (по истории)', live: ' (по живой проверке)' }[e.approvedBy] || '') : (e.approvedBy === 'veto' ? ' (отозвана живой проверкой)' : '');
    lines.push(`• ${e.label}: ${e.approved ? 'ДОПУЩЕНА' + by : 'не допущена' + by}${susp}. История: сделок ${e.n}, среднее ${sign(e.mean)}%, PF ${f(e.pf)}. В тени вживую: ${e.liveN || 0}${e.liveN ? `, среднее ${sign(e.liveMean)}%, PF ${f(e.livePf)}` : ''}. Сделок на счёте: ${live.n}`);
  }
  const approved = names.filter((n) => table[n] && table[n].approved);
  if (!approved.length) lines.push('', 'Ни одна стратегия не прошла проверку, поэтому бот сидит в деньгах. Это нормально: нет преимущества, нет сделок.');

  const fngB = bucket(state.trades, (t) => (t.fng == null ? null : t.fng < 30 ? 'страх' : t.fng >= 60 ? 'жадность' : 'нейтрально')).filter((b) => b.n >= 5);
  if (fngB.length) lines.push('', 'Индекс страха и жадности при входе: ' + fngB.map((b) => `${b.k}: n=${b.n}, среднее ${sign(b.mean)}%`).join('; '));
  const newsB = bucket(state.trades, (t) => (t.news_score == null ? null : t.news_score > 0 ? 'новости позитивные' : t.news_score < 0 ? 'новости негативные' : 'без новостей')).filter((b) => b.n >= 5);
  if (newsB.length) lines.push('По новостному фону: ' + newsB.map((b) => `${b.k}: n=${b.n}, среднее ${sign(b.mean)}%`).join('; '));
  lines.push(`Тормозов по новостям: ${state.stats.news_rejects}, отказов риск-менеджера: ${state.stats.risk_rejects}.`);

  const all = stats(state.trades);
  lines.push('');
  if (all.n < 30) lines.push(`Живых сделок пока ${all.n}: для выводов этого мало (нужно хотя бы 30, лучше 100).`);
  else if (eq <= start) lines.push('⛔ Счёт не в плюсе. О реальных деньгах речи быть не должно.');
  else lines.push('🟡 Счёт в плюсе, но это ещё не доказательство. Проверьте, обгоняет ли он простое удержание монет.');
  lines.push('Важно: оценка по 30 дням истории предварительная и не гарантирует прибыль.');
  return lines.join('\n');
}

module.exports = { buildReport };
