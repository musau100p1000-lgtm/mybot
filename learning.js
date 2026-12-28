'use strict';
// ОТЧЁТ ОБУЧЕНИЯ. Обучение идёт двумя путями:
//  1) Каждый час все стратегии заново проверяются на свежей истории (допуск к торговле).
//  2) Все стратегии постоянно торгуют «в тени» вживую, итоги копятся в постоянной памяти (kb.js).
//     Хорошие живые результаты повышают доверие к стратегии, плохие отзывают допуск.

const { STRATEGIES } = require('./strategies');
const { stats } = require('./backtest');
const kbMod = require('./kb');

const f = (x, d = 2) => Number(x).toFixed(d);
const sign = (x) => (x >= 0 ? '+' : '') + f(x);
const REG = { up: 'рост', down: 'падение', range: 'боковик', na: '?' };

function bucket(trades, keyFn) {
  const groups = {};
  for (const t of trades) {
    const k = keyFn(t);
    if (k == null) continue;
    (groups[k] = groups[k] || []).push(t);
  }
  return Object.entries(groups).map(([k, list]) => ({ k, ...stats(list) }));
}

function buildReport(state, cfg, eq, benchPct, label = '') {
  const names = cfg.strategies_enabled || Object.keys(STRATEGIES);
  const start = cfg.trading.start_capital;
  const kb = kbMod.ensure(state);
  const table = state.eval ? state.eval.table : {};
  const lines = [`🧠 НЕДЕЛЬНЫЙ РАЗБОР${label ? ' [' + label + ']' : ''}`];
  lines.push(`Счёт: ${f(eq)} (${sign(((eq - start) / start) * 100)}%). Просто держать BTC и ETH: ${sign(benchPct)}%.`);

  lines.push('', 'Стратегии: история 30 дней | живая проверка в тени (вся память)');
  for (const name of names) {
    const e = table[name];
    if (!e) continue;
    const susp = state.suspended && state.suspended[name] > Date.now() ? ' ⏸' : '';
    const status = e.approved ? (e.trust === 'confirmed' ? '✅ подтверждена' : '🟡 пробная') : (e.approvedBy === 'veto' ? '⛔ отозвана' : '— не допущена');
    lines.push(`• ${e.label}${susp}: ${status}. История n=${e.n}, ${sign(e.mean)}%. В тени n=${e.liveN || 0}${e.liveN ? `, ${sign(e.liveMean)}%, PF ${f(e.livePf)}` : ''}`);
  }
  const approved = names.filter((n) => table[n] && table[n].approved);
  if (!approved.length) lines.push('', 'Ни одна стратегия не допущена: счёт в деньгах. Идёт сбор живых данных в тени.');

  // Что память знает про режимы рынка: лучшие пары «стратегия + режим»
  const regimeRows = Object.entries(kb.sr).map(([k, a]) => ({ k, ...kbMod.aggStats(a) })).filter((r) => r.n >= 10 && !r.k.endsWith('|na'));
  regimeRows.sort((a, b) => b.t - a.t);
  if (regimeRows.length) {
    const show = (r) => { const [n, g] = r.k.split('|'); return `${STRATEGIES[n] ? STRATEGIES[n].label : n} в режиме «${REG[g]}»: n=${r.n}, ${sign(r.mean)}%`; };
    lines.push('', 'Память: лучше всего ' + show(regimeRows[0]) + (regimeRows.length > 1 ? '; хуже всего ' + show(regimeRows[regimeRows.length - 1]) : ''));
  }
  if (kb.log.length) lines.push('Последние переключения: ' + kb.log.slice(-3).map((l) => `${l.t} ${l.text.replace('📚 ', '')}`).join(' / '));

  const fngB = bucket(state.trades, (t) => (t.fng == null ? null : t.fng < 30 ? 'страх' : t.fng >= 60 ? 'жадность' : 'нейтрально')).filter((b) => b.n >= 5);
  if (fngB.length) lines.push('Индекс страха/жадности при входе: ' + fngB.map((b) => `${b.k}: n=${b.n}, ${sign(b.mean)}%`).join('; '));
  lines.push(`Тормозов по новостям: ${state.stats.news_rejects}, отказов риск-менеджера: ${state.stats.risk_rejects}, пропусков по режиму: ${state.stats.regime_skips || 0}.`);

  const all = stats(state.trades);
  lines.push('');
  if (all.n < 30) lines.push(`Сделок на счёте пока ${all.n}: для выводов этого мало (нужно хотя бы 30, лучше 100).`);
  else if (eq <= start) lines.push('⛔ Счёт не в плюсе. О реальных деньгах речи быть не должно.');
  else lines.push('🟡 Счёт в плюсе, но это ещё не доказательство. Проверьте, обгоняет ли он простое удержание монет.');
  lines.push('Оценка по 30 дням предварительная и не гарантирует прибыль.');
  return lines.join('\n');
}

module.exports = { buildReport };
