'use strict';
// ГЛАВНЫЙ ФАЙЛ БОТА (виртуальная торговля, реальные деньги не используются).
//
// Запуск:
//   node bot.js            — работать постоянно
//   node bot.js --once     — сделать одну проверку и выйти (для теста)
//   node bot.js --status   — показать текущее состояние

const fs = require('fs');
const path = require('path');
const { ema, rsi } = require('./indicators');
const telegram = require('./telegram');
const learning = require('./learning');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const DAY_MS = 24 * 60 * 60 * 1000;
const f = (x, d = 2) => Number(x).toFixed(d);

// ---------- Настройки и состояние ----------

function loadEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  if (cfg.mode !== 'paper') {
    throw new Error('В этой версии разрешён только режим "paper" (виртуальная торговля). Реальная торговля намеренно не включена.');
  }
  return cfg;
}

function newState(cfg) {
  return {
    cash: cfg.trading.start_capital,
    position: null,
    trades: [],
    day: null,
    last_signal_time: null,
    last_learning_ms: Date.now(),
    last_heartbeat_ms: Date.now(),
    params: {},
    created: new Date().toISOString(),
  };
}

function loadState(cfg) {
  if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  return newState(cfg);
}

function saveState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE); // так файл не испортится, даже если выключат питание
}

// ---------- Торговая логика ----------

function currentParams(state, cfg) {
  return { rsi_oversold: state.params.rsi_oversold ?? cfg.strategy.rsi_oversold };
}

function equity(state, price) {
  return state.cash + (state.position ? state.position.qty * price : 0);
}

function rollDay(state, eq, now) {
  const date = new Date(now).toISOString().slice(0, 10);
  if (!state.day || state.day.date !== date) state.day = { date, start_equity: eq, notified: false };
}

// Сигнал на покупку: цена сильно упала (RSI низкий), НО это не обвал:
// цена не должна быть ниже трендовой линии EMA больше, чем на trend_tolerance_pct процентов.
function getSignal(closes, cfg, params) {
  const r = rsi(closes, cfg.strategy.rsi_period);
  const e = ema(closes, cfg.strategy.ema_period);
  const i = closes.length - 1;
  if (r[i] == null || e[i] == null) return { action: 'none', rsi: null };
  const floor = e[i] * (1 - cfg.strategy.trend_tolerance_pct / 100);
  const buy = r[i] < params.rsi_oversold && closes[i] > floor;
  return { action: buy ? 'buy' : 'none', rsi: r[i], ema: e[i] };
}

function openPosition(state, cfg, price, now, rsiVal) {
  const fill = price * (1 + cfg.trading.slippage_pct / 100);
  const spend = state.cash * (cfg.risk.position_size_pct / 100);
  const fee = spend * (cfg.trading.fee_pct / 100);
  const qty = (spend - fee) / fill;
  state.cash -= spend;
  const tp = fill * (1 + cfg.strategy.take_profit_pct / 100);
  const sl = fill * (1 - cfg.strategy.stop_loss_pct / 100);
  state.position = {
    entry_price: fill, qty, spent: spend,
    entry_time: new Date(now).toISOString(), entry_rsi: rsiVal, tp, sl,
  };
  return {
    type: 'open',
    text: `🟢 ВИРТУАЛЬНАЯ ПОКУПКА\nЦена: ${f(fill)}\nСумма: ${f(spend)}\nRSI: ${f(rsiVal, 1)}\nЦель (тейк-профит): ${f(tp)}\nЗащита (стоп-лосс): ${f(sl)}`,
  };
}

function closePosition(state, cfg, price, now, reason) {
  const p = state.position;
  const fill = price * (1 - cfg.trading.slippage_pct / 100);
  const proceeds = p.qty * fill;
  const net = proceeds - proceeds * (cfg.trading.fee_pct / 100);
  state.cash += net;
  const profit = net - p.spent;
  const pct = (profit / p.spent) * 100;
  state.trades.push({
    id: state.trades.length + 1,
    entry_time: p.entry_time, exit_time: new Date(now).toISOString(),
    entry_price: p.entry_price, exit_price: fill, entry_rsi: p.entry_rsi,
    reason, profit_usd: profit, profit_pct: pct,
  });
  state.position = null;
  const label = reason === 'take_profit' ? 'цель достигнута' : 'сработал стоп-лосс';
  return {
    type: 'close',
    text: `${profit > 0 ? '✅' : '🔴'} ВИРТУАЛЬНАЯ ПРОДАЖА (${label})\nЦена: ${f(fill)}\nРезультат: ${f(profit)} (${f(pct)}%)\nСчёт: ${f(state.cash)}`,
  };
}

// Один шаг логики. Используется и ботом, и тестом (selftest.js).
function step(state, cfg, closes, price, now, candleTime) {
  const events = [];
  const params = currentParams(state, cfg);
  const eq = equity(state, price);
  rollDay(state, eq, now);

  if (state.position) {
    if (price >= state.position.tp) events.push(closePosition(state, cfg, price, now, 'take_profit'));
    else if (price <= state.position.sl) events.push(closePosition(state, cfg, price, now, 'stop_loss'));
  } else if (candleTime !== state.last_signal_time) {
    state.last_signal_time = candleTime; // новую свечу проверяем ровно один раз
    const sig = getSignal(closes.slice(-600), cfg, params);
    const limit = state.day.start_equity * (1 - cfg.risk.max_daily_loss_pct / 100);
    const blocked = eq < limit;
    if (sig.action === 'buy' && !blocked) {
      events.push(openPosition(state, cfg, price, now, sig.rsi));
    } else if (sig.action === 'buy' && blocked && !state.day.notified) {
      state.day.notified = true;
      events.push({ type: 'info', text: '🛡️ Дневной лимит убытка достигнут — новые покупки сегодня отключены.' });
    }
  }
  return events;
}

function statusText(state, cfg, price) {
  const eq = equity(state, price);
  const w = state.trades.filter((t) => t.profit_usd > 0).length;
  const start = cfg.trading.start_capital;
  return [
    '📊 СТАТУС (виртуальный счёт)',
    `Капитал: ${f(eq)} (старт ${f(start)}, ${f(((eq - start) / start) * 100)}%)`,
    `Закрытых сделок: ${state.trades.length}, выигрышных: ${w}`,
    state.position
      ? `Открыта позиция: вход ${f(state.position.entry_price)}, сейчас ${f(price)}`
      : 'Открытых позиций нет',
    `Порог RSI: ${currentParams(state, cfg).rsi_oversold}`,
  ].join('\n');
}

// ---------- Работа с биржей (только публичные цены, ключи не нужны) ----------

async function fetchCandles(cfg) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${cfg.trading.pair}&interval=${cfg.trading.timeframe_minutes}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('Биржа ответила HTTP ' + res.status);
  const data = await res.json();
  if (data.error && data.error.length) throw new Error(data.error.join(', '));
  const key = Object.keys(data.result).find((k) => k !== 'last');
  return data.result[key]; // [время, open, high, low, close, vwap, volume, count]
}

async function liveCycle(cfg, state) {
  const candles = await fetchCandles(cfg);
  if (candles.length < cfg.strategy.ema_period + 20) throw new Error('Слишком мало свечей от биржи');
  const closed = candles.slice(0, -1); // последняя свеча ещё не закрыта
  const price = parseFloat(candles[candles.length - 1][4]);
  const closes = closed.map((c) => parseFloat(c[4]));
  const candleTime = closed[closed.length - 1][0];
  const now = Date.now();

  for (const e of step(state, cfg, closes, price, now, candleTime)) await telegram.send(e.text);

  // Раз в сутки сообщаем, что бот жив
  if (now - state.last_heartbeat_ms >= DAY_MS) {
    state.last_heartbeat_ms = now;
    await telegram.send('💓 Бот работает.\n' + statusText(state, cfg, price));
  }

  // Недельный разбор
  if (cfg.learning.enabled && now - state.last_learning_ms >= cfg.learning.interval_days * DAY_MS) {
    state.last_learning_ms = now;
    const report = learning.analyze(state.trades, cfg, currentParams(state, cfg).rsi_oversold);
    await telegram.send(report.text);
    if (report.ready && report.suggestion != null && cfg.learning.auto_apply) {
      state.params.rsi_oversold = report.suggestion;
      await telegram.send(`🔧 Порог RSI изменён на ${report.suggestion} (auto_apply включён).`);
    }
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const logFile = path.join(DATA_DIR, 'learning_log.json');
    const log = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
    log.push({ time: new Date(now).toISOString(), report: report.text, suggestion: report.suggestion });
    fs.writeFileSync(logFile, JSON.stringify(log, null, 2));
  }

  saveState(state);
  return price;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  loadEnv();
  const cfg = loadConfig();
  const state = loadState(cfg);
  const args = process.argv.slice(2);

  if (args.includes('--status')) {
    let price = state.position ? state.position.entry_price : 0;
    try {
      const c = await fetchCandles(cfg);
      price = parseFloat(c[c.length - 1][4]);
    } catch (e) { /* без интернета покажем по последним данным */ }
    console.log(statusText(state, cfg, price));
    return;
  }

  if (args.includes('--once')) {
    const price = await liveCycle(cfg, state);
    console.log(`Проверка выполнена. Текущая цена ${cfg.trading.pair}: ${f(price)}`);
    console.log(statusText(state, cfg, price));
    return;
  }

  let running = true;
  const stop = () => { running = false; saveState(state); console.log('Остановлено, состояние сохранено.'); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  await telegram.send(`🚀 Бот запущен (ВИРТУАЛЬНЫЙ режим). Пара ${cfg.trading.pair}, свечи ${cfg.trading.timeframe_minutes} мин.`);
  let errors = 0;
  while (running) {
    try {
      await liveCycle(cfg, state);
      if (errors >= 5) await telegram.send('✅ Связь восстановилась.');
      errors = 0;
    } catch (e) {
      errors++;
      console.error(`Ошибка (${errors} подряд): ${e.message}`);
      if (errors === 5) await telegram.send(`⚠️ 5 ошибок подряд. Последняя: ${e.message}`);
    }
    const wait = Math.min(cfg.trading.check_interval_seconds * (errors + 1), 600);
    await sleep(wait * 1000);
  }
}

module.exports = { step, newState, getSignal, equity, statusText };

if (require.main === module) {
  main().catch((e) => { console.error('Ошибка запуска:', e.message); process.exit(1); });
}
