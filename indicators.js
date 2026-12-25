'use strict';
// Технические индикаторы. Ничего менять не нужно.

// EMA — скользящая средняя, которая сильнее «слушает» свежие цены.
function ema(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

// Простая скользящая средняя.
function sma(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

// Скользящее стандартное отклонение (мера «размаха» цены).
function stdev(values, period) {
  const m = sma(values, period);
  const out = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    let s = 0;
    for (let j = i - period + 1; j <= i; j++) s += (values[j] - m[i]) ** 2;
    out[i] = Math.sqrt(s / period);
  }
  return out;
}

// RSI (метод Уайлдера) — число от 0 до 100. Низкое значение: цена недавно сильно падала.
function rsi(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgG = gain / period;
  let avgL = loss / period;
  out[period] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgG = (avgG * (period - 1) + g) / period;
    avgL = (avgL * (period - 1) + l) / period;
    out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}

// ATR — «средний размах свечи». Нужен, чтобы ставить стоп-лосс по реальной волатильности.
function atr(high, low, close, period) {
  const n = close.length;
  const out = new Array(n).fill(null);
  if (n <= period) return out;
  const tr = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    tr[i] = Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1]), Math.abs(low[i] - close[i - 1]));
  }
  let a = 0;
  for (let i = 1; i <= period; i++) a += tr[i];
  a /= period;
  out[period] = a;
  for (let i = period + 1; i < n; i++) {
    a = (a * (period - 1) + tr[i]) / period;
    out[i] = a;
  }
  return out;
}

// Максимум за n предыдущих значений (текущее не учитывается).
function highestPrev(values, n) {
  const out = new Array(values.length).fill(null);
  for (let i = n; i < values.length; i++) {
    let m = -Infinity;
    for (let j = i - n; j < i; j++) if (values[j] != null && values[j] > m) m = values[j];
    out[i] = m === -Infinity ? null : m;
  }
  return out;
}

// Минимум за n предыдущих значений.
function lowestPrev(values, n) {
  const out = new Array(values.length).fill(null);
  for (let i = n; i < values.length; i++) {
    let m = Infinity;
    for (let j = i - n; j < i; j++) if (values[j] != null && values[j] < m) m = values[j];
    out[i] = m === Infinity ? null : m;
  }
  return out;
}

// MACD: разница быстрой и медленной EMA, её сигнальная линия и гистограмма.
function macd(values, fast = 12, slow = 26, sig = 9) {
  const ef = ema(values, fast);
  const es = ema(values, slow);
  const line = values.map((_, i) => (ef[i] == null || es[i] == null ? null : ef[i] - es[i]));
  const first = line.findIndex((v) => v != null);
  const signal = new Array(values.length).fill(null);
  if (first >= 0 && values.length - first >= sig) {
    const e = ema(line.slice(first), sig);
    for (let i = 0; i < e.length; i++) signal[first + i] = e[i];
  }
  const hist = line.map((v, i) => (v == null || signal[i] == null ? null : v - signal[i]));
  return { line, signal, hist };
}

// Supertrend: трендовая линия на основе ATR. dir = 1 (тренд вверх) или -1 (вниз).
function supertrend(high, low, close, period = 10, mult = 3) {
  const n = close.length;
  const a = atr(high, low, close, period);
  const dir = new Array(n).fill(null);
  const line = new Array(n).fill(null);
  let fu = null;
  let fl = null;
  let d = 1;
  for (let i = 0; i < n; i++) {
    if (a[i] == null) continue;
    const hl2 = (high[i] + low[i]) / 2;
    const bu = hl2 + mult * a[i];
    const bl = hl2 - mult * a[i];
    if (fu === null) {
      fu = bu; fl = bl; d = close[i] > hl2 ? 1 : -1;
    } else {
      const pfu = fu;
      const pfl = fl;
      fu = bu < pfu || close[i - 1] > pfu ? bu : pfu;
      fl = bl > pfl || close[i - 1] < pfl ? bl : pfl;
      if (d === -1 && close[i] > fu) d = 1;
      else if (d === 1 && close[i] < fl) d = -1;
    }
    dir[i] = d;
    line[i] = d === 1 ? fl : fu;
  }
  return { dir, line };
}

module.exports = { ema, sma, stdev, rsi, atr, highestPrev, lowestPrev, macd, supertrend };
