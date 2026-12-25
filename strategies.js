'use strict';
// БИБЛИОТЕКА СТРАТЕГИЙ. Каждая стратегия отвечает на два вопроса:
//   signal — «покупать сейчас?»      exit — «пора выходить по сигналу?»
// Плюс у каждой есть стоп-лосс и цель, измеряемые в ATR (размах свечи),
// и максимальное время удержания в свечах.
// Бот не «верит» ни одной из них: сам проверяет каждую на истории и торгует только теми,
// которые прошли проверку (см. backtest.js).

const { ema, rsi, atr, sma, stdev, highestPrev, lowestPrev, macd, supertrend } = require('./indicators');

// Считает все индикаторы один раз для одной пары.
function prepare(candles) {
  const close = candles.map((c) => c.c);
  const high = candles.map((c) => c.h);
  const low = candles.map((c) => c.l);
  const bbMid = sma(close, 20);
  const bbSd = stdev(close, 20);
  const bbUp = bbMid.map((m, i) => (m == null || bbSd[i] == null ? null : m + 2 * bbSd[i]));
  const bbLow = bbMid.map((m, i) => (m == null || bbSd[i] == null ? null : m - 2 * bbSd[i]));
  const bbw = bbMid.map((m, i) => (m == null || bbUp[i] == null ? null : (bbUp[i] - bbLow[i]) / m));
  const mc = macd(close);
  const st = supertrend(high, low, close, 10, 3);
  return {
    n: close.length,
    time: candles.map((c) => c.t),
    close, high, low,
    ema20: ema(close, 20), ema50: ema(close, 50), ema100: ema(close, 100), ema200: ema(close, 200),
    rsi: rsi(close, 14),
    atr: atr(high, low, close, 14),
    bbMid, bbLow, bbUp, bbw,
    bbwMin: lowestPrev(bbw, 120),
    sma5: sma(close, 5), sma200: sma(close, 200),
    ema104: ema(close, 104), // примерно EMA(26) на 4-часовых свечах: «старший таймфрейм»
    rsi2: rsi(close, 2),
    macdHist: mc.hist,
    stDir: st.dir,
    dh20: highestPrev(high, 20),
    dl10: lowestPrev(low, 10),
    dh55: highestPrev(high, 55),
    dl20: lowestPrev(low, 20),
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

// ---- Стратегии известных систем (все проверяются ботом так же, как и остальные) ----
Object.assign(STRATEGIES, {
  // 6. «Черепахи» Ричарда Денниса, система 2: пробой максимума 55 свечей, выход по минимуму 20.
  turtle55: {
    label: 'Черепахи: пробой 55', sl_atr: 2, tp_atr: 10, max_hold: 200,
    signal: (x, i) => ok(x.dh55[i], x.atr[i]) && x.close[i] > x.dh55[i],
    exit: (x, i) => ok(x.dl20[i]) && x.close[i] < x.dl20[i],
  },
  // 7. RSI(2) Ларри Коннорса: очень короткая перепроданность в общем растущем тренде.
  connors_rsi2: {
    label: 'RSI(2) Коннорса', sl_atr: 2.5, tp_atr: 4, max_hold: 12,
    signal: (x, i) => ok(x.rsi2[i], x.sma200[i], x.atr[i]) && x.rsi2[i] < 10 && x.close[i] > x.sma200[i],
    exit: (x, i) => ok(x.sma5[i]) && x.close[i] > x.sma5[i],
  },
  // 8. «Сжатие» (идея TTM Squeeze, Джон Картер): после затишья цена пробивает верхнюю полосу.
  squeeze_breakout: {
    label: 'Сжатие и пробой (Боллинджер)', sl_atr: 2, tp_atr: 5, max_hold: 48,
    signal: (x, i) => i >= 140 && ok(x.bbUp[i], x.bbw[i - 1], x.bbwMin[i - 1], x.ema50[i], x.atr[i])
      && x.bbw[i - 1] <= x.bbwMin[i - 1] * 1.25 && x.close[i] > x.bbUp[i] && x.close[i] > x.ema50[i],
    exit: (x, i) => ok(x.bbMid[i]) && x.close[i] < x.bbMid[i],
  },
  // 9. MACD: гистограмма стала положительной при цене выше долгого тренда.
  macd_trend: {
    label: 'MACD по тренду', sl_atr: 2.5, tp_atr: 6, max_hold: 96,
    signal: (x, i) => i >= 1 && ok(x.macdHist[i], x.macdHist[i - 1], x.ema200[i], x.atr[i])
      && x.macdHist[i] > 0 && x.macdHist[i - 1] <= 0 && x.close[i] > x.ema200[i],
    exit: (x, i) => ok(x.macdHist[i]) && x.macdHist[i] < 0,
  },
  // 10. Supertrend: покупка в момент разворота линии вверх.
  supertrend: {
    label: 'Supertrend', sl_atr: 2.5, tp_atr: 8, max_hold: 150,
    signal: (x, i) => i >= 1 && ok(x.stDir[i], x.stDir[i - 1], x.atr[i]) && x.stDir[i] === 1 && x.stDir[i - 1] === -1,
    exit: (x, i) => ok(x.stDir[i]) && x.stDir[i] === -1,
  },
  // 11. Тройной экран Александра Элдера: старший тренд вверх (≈4 часа), вход на откате внутри него.
  elder_screens: {
    label: 'Элдер: откат по старшему тренду', sl_atr: 2, tp_atr: 3.5, max_hold: 36,
    signal: (x, i) => i >= 4 && ok(x.ema104[i], x.ema104[i - 4], x.rsi[i], x.atr[i])
      && x.ema104[i] > x.ema104[i - 4] && x.close[i] > x.ema104[i] && x.rsi[i] < 38,
    exit: (x, i) => ok(x.rsi[i]) && x.rsi[i] > 60,
  },
});

// Режим рынка по одной монете: рост, падение или боковик.
function regimeOf(x, i) {
  if (!ok(x.close[i], x.ema50[i], x.ema200[i])) return 'na';
  if (x.close[i] > x.ema200[i] && x.ema50[i] > x.ema200[i]) return 'up';
  if (x.close[i] < x.ema200[i] && x.ema50[i] < x.ema200[i]) return 'down';
  return 'range';
}

module.exports = { STRATEGIES, prepare, regimeOf };
