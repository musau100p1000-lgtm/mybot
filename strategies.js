'use strict';
// БИБЛИОТЕКА СТРАТЕГИЙ. Каждая стратегия отвечает на два вопроса:
//   signal — «покупать сейчас?»      exit — «пора выходить по сигналу?»
// Плюс у каждой есть стоп-лосс и цель, измеряемые в ATR (размах свечи),
// и максимальное время удержания в свечах.
// Бот не «верит» ни одной из них: сам проверяет каждую на истории и торгует только теми,
// которые прошли проверку (см. backtest.js).

const { ema, rsi, atr, sma, stdev, highestPrev, lowestPrev } = require('./indicators');

// Считает все индикаторы один раз для одной пары.
function prepare(candles) {
  const close = candles.map((c) => c.c);
  const high = candles.map((c) => c.h);
  const low = candles.map((c) => c.l);
  const bbMid = sma(close, 20);
  const bbSd = stdev(close, 20);
  return {
    n: close.length,
    time: candles.map((c) => c.t),
    close, high, low,
    ema20: ema(close, 20), ema50: ema(close, 50), ema100: ema(close, 100), ema200: ema(close, 200),
    rsi: rsi(close, 14),
    atr: atr(high, low, close, 14),
    bbMid,
    bbLow: bbMid.map((m, i) => (m == null || bbSd[i] == null ? null : m - 2 * bbSd[i])),
    dh20: highestPrev(high, 20),
    dl10: lowestPrev(low, 10),
  };
}

const ok = (...v) => v.every((x) => x !== null && x !== undefined && Number.isFinite(x));

const STRATEGIES = {
  // 1. Откат: цена резко упала, но это не обвал относительно тренда.
  rsi_dip: {
    label: 'Откат по RSI', sl_atr: 1.5, tp_atr: 2.5, max_hold: 24,
    signal: (x, i) => ok(x.rsi[i], x.ema100[i], x.atr[i]) && x.rsi[i] < 30 && x.close[i] > x.ema100[i] * 0.97,
    exit: (x, i) => ok(x.rsi[i]) && x.rsi[i] > 55,
  },
  // 2. Тренд: быстрая средняя пересекла медленную вверх, и цена выше долгого тренда.
  ema_trend: {
    label: 'Следование тренду (EMA)', sl_atr: 2.5, tp_atr: 6, max_hold: 120,
    signal: (x, i) => i >= 1 && ok(x.ema20[i], x.ema50[i], x.ema20[i - 1], x.ema50[i - 1], x.ema200[i], x.atr[i])
      && x.ema20[i] > x.ema50[i] && x.ema20[i - 1] <= x.ema50[i - 1] && x.close[i] > x.ema200[i],
    exit: (x, i) => ok(x.ema20[i], x.ema50[i]) && x.ema20[i] < x.ema50[i],
  },
  // 3. Пробой: цена вышла выше максимума последних 20 свечей.
  breakout: {
    label: 'Пробой максимума', sl_atr: 2, tp_atr: 5, max_hold: 72,
    signal: (x, i) => ok(x.dh20[i], x.ema50[i], x.atr[i]) && x.close[i] > x.dh20[i] && x.close[i] > x.ema50[i],
    exit: (x, i) => ok(x.dl10[i]) && x.close[i] < x.dl10[i],
  },
  // 4. Возврат к среднему: цена пробила нижнюю полосу Боллинджера при низком RSI.
  bollinger_revert: {
    label: 'Возврат к средней (Боллинджер)', sl_atr: 2, tp_atr: 3, max_hold: 24,
    signal: (x, i) => ok(x.bbLow[i], x.rsi[i], x.atr[i]) && x.close[i] < x.bbLow[i] && x.rsi[i] < 35,
    exit: (x, i) => ok(x.bbMid[i]) && x.close[i] > x.bbMid[i],
  },
  // 5. Откат внутри роста: тренд вверх, RSI вернулся выше 40 после просадки.
  momentum_pullback: {
    label: 'Откат в растущем тренде', sl_atr: 2, tp_atr: 4, max_hold: 48,
    signal: (x, i) => i >= 1 && ok(x.ema50[i], x.ema200[i], x.rsi[i], x.rsi[i - 1], x.atr[i])
      && x.ema50[i] > x.ema200[i] && x.rsi[i - 1] < 40 && x.rsi[i] >= 40,
    exit: (x, i) => ok(x.rsi[i]) && x.rsi[i] > 70,
  },
};

module.exports = { STRATEGIES, prepare };
