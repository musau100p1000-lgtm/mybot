'use strict';
// РИСК-МЕНЕДЖЕР (идеи из навыков trader-risk и trader-budget, переделаны под крипто 24/7).
// Каждая покупка сначала проходит через эти проверки. Если хоть одна не пройдена, покупки нет.

// Суммарный риск открытых позиций (до стоп-лоссов), в % счёта.
function openHeat(state) {
  return Object.values(state.positions).reduce((a, p) => a + (p.heat || 0), 0);
}

// Размер позиции: рискуем фиксированной долей счёта до стоп-лосса (умноженной на коэффициент доверия),
// но не больше лимитов на позицию, на резерв наличных и на суммарный риск всех позиций.
function sizeOrder(state, cfg, equity, entry, sl, riskMult = 1) {
  const R = cfg.risk;
  const stopDist = (entry - sl) / entry;
  if (!(stopDist > 0)) return 0;
  const available = state.cash - (equity * R.cash_buffer_pct) / 100;
  const room = Math.max(0, R.max_portfolio_heat_pct - openHeat(state));
  let notional = (equity * R.risk_per_trade_pct * riskMult) / 100 / stopDist;
  notional = Math.min(notional, (equity * R.max_position_pct) / 100, available, (equity * room) / 100 / stopDist);
  // На маленьком счёте нужная сумма бывает меньше минимального ордера биржи. Тогда берём минимальный ордер,
  // но только если реальный риск (до стоп-лосса) остаётся в допустимых пределах. Иначе сделку пропускаем.
  if (notional < R.min_order_usd) {
    const cand = R.min_order_usd;
    const riskPct = ((cand * stopDist) / equity) * 100;
    const shareCap = Math.max(R.max_position_pct, R.min_order_max_share_pct ?? 60);
    const ok = cand <= available && cand <= (equity * shareCap) / 100
      && riskPct <= (R.max_risk_per_trade_pct ?? R.risk_per_trade_pct) && riskPct <= room;
    return ok ? cand : 0;
  }
  return Math.max(0, notional);
}

function checkOrder(state, cfg, o, equity, now) {
  const R = cfg.risk;
  const why = [];
  if ((R.blocked || []).includes(o.pair)) why.push('пара в чёрном списке');
  if (state.paused_until && now < state.paused_until) why.push('пауза после просадки');
  if (state.blocks && state.blocks[o.pair] && now < state.blocks[o.pair]) why.push('тревожная новость');
  if (state.positions[o.pair]) why.push('по паре уже есть позиция');
  if (Object.keys(state.positions).length >= R.max_concurrent) why.push('лимит одновременных позиций');
  if (state.day.orders >= R.max_orders_per_day) why.push('лимит сделок в день');
  if (equity < state.day.start_equity * (1 - R.max_daily_loss_pct / 100)) why.push('дневной лимит убытка');
  if (o.heat != null && openHeat(state) + o.heat > R.max_portfolio_heat_pct + 1e-9) why.push('лимит суммарного риска');
  if (o.notional < R.min_order_usd) why.push('слишком маленькая сумма');
  // Минимальный ордер биржи может занимать чуть больше обычного лимита доли счёта (см. sizeOrder)
  const shareCap = o.notional <= R.min_order_usd + 1e-9 ? Math.max(R.max_position_pct, R.min_order_max_share_pct ?? 60) : R.max_position_pct;
  if (o.notional > (equity * shareCap) / 100 + 1e-9) why.push('больше лимита на позицию');
  if (state.cash - o.notional < (equity * R.cash_buffer_pct) / 100 - 1e-9) why.push('нарушен резерв наличных');
  return { pass: why.length === 0, reasons: why };
}

module.exports = { sizeOrder, checkOrder, openHeat };
