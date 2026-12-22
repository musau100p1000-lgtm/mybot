'use strict';
// ГЛАВНЫЙ ФАЙЛ БОТА, версия 2 (виртуальная торговля, реальные деньги не используются).
//
//   node bot.js            — работать постоянно (для своего сервера)
//   node bot.js --once     — одна проверка и выход (так запускает GitHub)
//   node bot.js --status   — показать состояние
//   node bot.js --report   — показать недельный разбор (ничего не отправляет)

const fs = require('fs');
const path = require('path');
const { STRATEGIES, prepare } = require('./strategies');
const { evaluateAll } = require('./backtest');
const { sizeOrder, checkOrder } = require('./risk');
const newsMod = require('./news');
const learning = require('./learning');
const telegram = require('./telegram');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const DAY_MS = 24 * 60 * 60 * 1000;
const f = (x, d = 2) => Number(x).toFixed(d);
const sign = (x) => (x >= 0 ? '+' : '') + f(x);

// ---------- Настройки и состояние ----------

function loadEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  if (cfg.mode !== 'paper') {
    throw new Error('Разрешён только режим "paper" (виртуальная торговля). Реальная торговля намеренно не включена.');
  }
  return cfg;
}

function newState(cfg) {
  return {
    version: 2,
    created: new Date().toISOString(),
    cash: cfg.trading.start_capital,
    positions: {},
    trades: [],
    day: null,
    last_candle: {},
    eval: null,
    suspended: {},
    live_reset: {},
    blocks: {},
    news_seen: [],
    news_score: {},
    fng: null,
    peak_equity: cfg.trading.start_capital,
    paused_until: null,
    bench: {},
    stats: { news_rejects: 0, risk_rejects: 0 },
    last_learning_ms: Date.now(),
    last_heartbeat_ms: Date.now(),
  };
}

function loadState(cfg) {
  if (fs.existsSync(STATE_FILE)) {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (s.version === 2) return s;
    fs.renameSync(STATE_FILE, path.join(DATA_DIR, 'state_v1_backup.json')); // старая версия: начинаем с чистого счёта
  }
  return newState(cfg);
}

function saveState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

// ---------- Счёт ----------

function equity(state, prices) {
  let eq = state.cash;
  for (const [pair, pos] of Object.entries(state.positions)) {
    const price = (prices && prices[pair]) ?? pos.last_price ?? pos.entry_price;
    eq += pos.qty * price;
  }
  return eq;
}

function rollDay(state, eq, now) {
  const date = new Date(now).toISOString().slice(0, 10);
  if (!state.day || state.day.date !== date) state.day = { date, start_equity: eq, orders: 0, notified: false };
}

function benchPct(state, prices) {
  const rel = Object.keys(state.bench).filter((p) => prices[p]).map((p) => prices[p] / state.bench[p] - 1);
  return rel.length ? (rel.reduce((a, b) => a + b, 0) / rel.length) * 100 : 0;
}

function openPosition(state, cfg, pair, name, ep, sl, tp, notional, now, ctx) {
  const fee = notional * (cfg.trading.fee_pct / 100);
  const qty = (notional - fee) / ep;
  state.cash -= notional;
  state.day.orders += 1;
  state.positions[pair] = {
    strategy: name, entry_price: ep, qty, spent: notional, sl, tp,
    entry_time: new Date(now).toISOString(), last_price: ep,
    news_score: ctx.news_score, fng: ctx.fng,
  };
  const S = STRATEGIES[name];
  return {
    type: 'open',
    text: `🟢 ВИРТУАЛЬНАЯ ПОКУПКА ${newsMod.coinName(pair)}\nСтратегия: ${S.label}\nЦена: ${f(ep, 4)}, сумма: ${f(notional)}\nСтоп-лосс: ${f(sl, 4)}, цель: ${f(tp, 4)}`,
  };
}

function closePosition(state, cfg, pair, price, now, reason) {
  const p = state.positions[pair];
  const fill = price * (1 - cfg.trading.slippage_pct / 100);
  const proceeds = p.qty * fill;
  const net = proceeds - proceeds * (cfg.trading.fee_pct / 100);
  state.cash += net;
  const profit = net - p.spent;
  const pct = (profit / p.spent) * 100;
  state.trades.push({
    id: state.trades.length + 1, pair, strategy: p.strategy,
    entry_time: p.entry_time, exit_time: new Date(now).toISOString(),
    entry_price: p.entry_price, exit_price: fill, reason,
    profit_usd: profit, profit_pct: pct, net_pct: pct, news_score: p.news_score, fng: p.fng,
  });
  if (state.trades.length > 1000) state.trades = state.trades.slice(-1000);
  delete state.positions[pair];
  const label = { take_profit: 'цель достигнута', stop_loss: 'сработал стоп-лосс', signal_exit: 'сигнал выхода', time_exit: 'вышло время' }[reason] || reason;
  return {
    type: 'close',
    text: `${profit > 0 ? '✅' : '🔴'} ВИРТУАЛЬНАЯ ПРОДАЖА ${newsMod.coinName(pair)} (${label})\nСтратегия: ${STRATEGIES[p.strategy].label}\nРезультат: ${sign(profit)} (${sign(pct)}%)\nСчёт: ${f(state.cash)}`,
  };
}

// ---------- Один шаг логики (используется и живым ботом, и тестом) ----------
// data = { пара: { candles: [{t,o,h,l,c,v}, ...] } }, последняя свеча ещё не закрыта.

function processCycle(state, cfg, data, news, now) {
  const events = [];
  const R = cfg.risk;
  const tfMs = cfg.trading.timeframe_minutes * 60 * 1000;
  const names = cfg.strategies_enabled || Object.keys(STRATEGIES);
  const pairs = Object.keys(data);

  const info = {};
  const prices = {};
  const prepCache = {};
  const getPrep = (p) => prepCache[p] || (prepCache[p] = prepare(info[p].closed));
  for (const p of pairs) {
    const c = data[p].candles;
    const closed = c.slice(0, -1);
    const candleTime = closed[closed.length - 1].t;
    info[p] = { price: c[c.length - 1].c, closed, candleTime, isNew: state.last_candle[p] !== candleTime };
    prices[p] = info[p].price;
    if (state.positions[p]) state.positions[p].last_price = info[p].price;
    if (!state.bench[p]) state.bench[p] = info[p].price;
  }

  const eq = equity(state, prices);
  rollDay(state, eq, now);
  if (news) {
    state.blocks = news.blocks || {};
    state.news_score = news.score || {};
    if (news.fng != null) state.fng = news.fng;
  }

  // Защита от большой просадки: пауза на несколько дней
  if (state.paused_until && now >= state.paused_until) {
    state.paused_until = null;
    state.peak_equity = eq;
    events.push({ type: 'info', text: '▶️ Пауза после просадки закончилась, бот снова ищет входы.' });
  }
  if (!state.paused_until) {
    state.peak_equity = Math.max(state.peak_equity || eq, eq);
    if (eq < state.peak_equity * (1 - R.max_drawdown_pct / 100)) {
      state.paused_until = now + R.pause_days_after_drawdown * DAY_MS;
      events.push({ type: 'info', text: `🛑 Просадка больше ${R.max_drawdown_pct}% от максимума. Новые покупки на паузе ${R.pause_days_after_drawdown} дн.` });
    }
  }

  // Управление открытыми позициями
  for (const p of Object.keys(state.positions)) {
    if (!info[p]) continue;
    const pos = state.positions[p];
    const S = STRATEGIES[pos.strategy];
    const price = info[p].price;
    let reason = null;
    if (price <= pos.sl) reason = 'stop_loss';
    else if (price >= pos.tp) reason = 'take_profit';
    else if (now - Date.parse(pos.entry_time) >= S.max_hold * tfMs) reason = 'time_exit';
    else if (info[p].isNew) {
      const x = getPrep(p);
      if (S.exit(x, x.n - 1)) reason = 'signal_exit';
    }
    if (reason) events.push(closePosition(state, cfg, p, price, now, reason));
  }

  // Переоценка стратегий на свежей истории (раз в новую свечу)
  if (!state.eval || pairs.some((p) => info[p].isNew)) {
    const prepared = {};
    for (const p of pairs) prepared[p] = getPrep(p);
    const table = evaluateAll(prepared, cfg, names);
    const before = state.eval ? names.filter((n) => state.eval.table[n] && state.eval.table[n].approved) : null;
    state.eval = { time: new Date(now).toISOString(), table };
    const after = names.filter((n) => table[n].approved);
    if (before === null || before.join() !== after.join()) {
      events.push({ type: 'info', text: `📚 Допущены к торговле: ${after.length ? after.map((n) => STRATEGIES[n].label).join(', ') : 'никто (бот остаётся в деньгах)'}` });
    }
  }

  // Отключение стратегий, которые стабильно проигрывают в живой (виртуальной) торговле
  const S2 = cfg.selection;
  for (const name of names) {
    const mine = state.trades.filter((t) => t.strategy === name);
    const recent = mine.slice(state.live_reset[name] || 0).slice(-S2.live_suspend_after);
    if (recent.length >= S2.live_suspend_after && recent.reduce((a, t) => a + t.net_pct, 0) / recent.length < 0) {
      state.suspended[name] = now + S2.live_suspend_days * DAY_MS;
      state.live_reset[name] = mine.length;
      events.push({ type: 'info', text: `⏸ Стратегия «${STRATEGIES[name].label}» отключена на ${S2.live_suspend_days} дн.: последние ${recent.length} сделок в среднем в минусе.` });
    }
  }

  // Поиск входов: только на новой закрытой свече, лучшие стратегии первыми
  const cands = [];
  for (const p of pairs) {
    if (!info[p].isNew || state.positions[p]) continue;
    const x = getPrep(p);
    const i = x.n - 1;
    for (const name of names) {
      const e = state.eval.table[name];
      if (!e.approved || (state.suspended[name] || 0) > now) continue;
      if (STRATEGIES[name].signal(x, i)) cands.push({ p, name, score: e.score, x, i });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  const done = new Set();
  for (const c of cands) {
    if (done.has(c.p)) continue;
    const S = STRATEGIES[c.name];
    const ep = info[c.p].price * (1 + cfg.trading.slippage_pct / 100);
    const a = c.x.atr[c.i];
    const sl = ep - S.sl_atr * a;
    const tp = ep + S.tp_atr * a;
    if (!(sl > 0)) continue;
    const eqNow = equity(state, prices);
    const notional = sizeOrder(state, cfg, eqNow, ep, sl);
    const verdict = checkOrder(state, cfg, { pair: c.p, notional }, eqNow, now);
    if (!verdict.pass) {
      if (verdict.reasons.includes('тревожная новость')) state.stats.news_rejects += 1;
      else state.stats.risk_rejects += 1;
      continue;
    }
    done.add(c.p);
    events.push(openPosition(state, cfg, c.p, c.name, ep, sl, tp, notional, now,
      { news_score: (state.news_score || {})[c.p] ?? 0, fng: state.fng }));
  }

  for (const p of pairs) state.last_candle[p] = info[p].candleTime;
  state.last_prices = prices;
  return events;
}

function statusText(state, cfg) {
  const prices = state.last_prices || {};
  const eq = equity(state, prices);
  const start = cfg.trading.start_capital;
  const names = cfg.strategies_enabled || Object.keys(STRATEGIES);
  const approved = state.eval ? names.filter((n) => state.eval.table[n].approved).map((n) => STRATEGIES[n].label) : [];
  const w = state.trades.filter((t) => t.profit_usd > 0).length;
  const lines = [
    '📊 СТАТУС (виртуальный счёт)',
    `Капитал: ${f(eq)} (старт ${f(start)}, ${sign(((eq - start) / start) * 100)}%). Для сравнения, простое удержание корзины: ${sign(benchPct(state, prices))}%`,
    `Закрытых сделок: ${state.trades.length}, выигрышных: ${w}`,
    Object.keys(state.positions).length
      ? 'Открыто: ' + Object.entries(state.positions).map(([p, pos]) => `${newsMod.coinName(p)} (${STRATEGIES[pos.strategy].label})`).join(', ')
      : 'Открытых позиций нет',
    `Допущены стратегии: ${approved.length ? approved.join(', ') : 'никто (бот в деньгах)'}`,
  ];
  if (state.fng != null) lines.push(`Индекс страха и жадности: ${state.fng}`);
  if (state.paused_until && state.paused_until > Date.now()) lines.push('⏸ Пауза после просадки');
  const blocked = Object.entries(state.blocks || {}).filter(([, t]) => t > Date.now()).map(([p]) => newsMod.coinName(p));
  if (blocked.length) lines.push(`Новостной тормоз: ${blocked.join(', ')}`);
  return lines.join('\n');
}

// ---------- Работа с биржей (только публичные цены, ключи не нужны) ----------

async function fetchCandles(cfg, pair) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${cfg.trading.timeframe_minutes}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('Биржа ответила HTTP ' + res.status);
  const data = await res.json();
  if (data.error && data.error.length) throw new Error(data.error.join(', '));
  const key = Object.keys(data.result).find((k) => k !== 'last');
  return data.result[key].map((c) => ({ t: c[0], o: +c[1], h: +c[2], l: +c[3], c: +c[4], v: +c[6] }));
}

async function liveCycle(cfg, state) {
  const now = Date.now();
  const data = {};
  const failed = [];
  await Promise.all(cfg.trading.pairs.map(async (p) => {
    try {
      const c = await fetchCandles(cfg, p);
      if (c.length >= 250) data[p] = { candles: c };
      else failed.push(`${p}: мало свечей`);
    } catch (e) { failed.push(`${p}: ${e.message}`); }
  }));
  if (!Object.keys(data).length) throw new Error('Не удалось получить цены: ' + failed.join('; '));
  if (failed.length) console.error('Часть пар недоступна: ' + failed.join('; '));

  // Новости проверяем не чаще раза в N минут (иначе сайты отвечают HTTP 429 «слишком часто»).
  // Между проверками действуют уже поставленные тормоза: они хранятся в состоянии бота.
  let news = null;
  const everyMs = (cfg.news.check_every_minutes || 30) * 60 * 1000;
  if (cfg.news.enabled && now - (state.news_last_ms || 0) >= everyMs) {
    state.news_last_ms = now;
    try { news = await newsMod.check(cfg, state, now); } catch (e) { console.error('Новости недоступны:', e.message); }
  }

  const events = processCycle(state, cfg, data, news, now);
  if (news) for (const n of news.notices) await telegram.send(n);
  for (const e of events) await telegram.send(e.text);

  if (now - state.last_heartbeat_ms >= DAY_MS) {
    state.last_heartbeat_ms = now;
    await telegram.send('💓 Бот работает.\n' + statusText(state, cfg));
  }
  if (now - state.last_learning_ms >= cfg.learning.report_interval_days * DAY_MS) {
    state.last_learning_ms = now;
    const prices = state.last_prices || {};
    await telegram.send(learning.buildReport(state, cfg, equity(state, prices), benchPct(state, prices)));
  }
  saveState(state);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  loadEnv();
  const cfg = loadConfig();
  const state = loadState(cfg);
  const args = process.argv.slice(2);

  if (args.includes('--status')) { console.log(statusText(state, cfg)); return; }
  if (args.includes('--report')) {
    const prices = state.last_prices || {};
    console.log(learning.buildReport(state, cfg, equity(state, prices), benchPct(state, prices)));
    return;
  }
  if (args.includes('--once')) {
    await liveCycle(cfg, state);
    console.log('Проверка выполнена.\n' + statusText(state, cfg));
    return;
  }

  let running = true;
  const stop = () => { running = false; saveState(state); console.log('Остановлено, состояние сохранено.'); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await telegram.send(`🚀 Бот v2 запущен (ВИРТУАЛЬНЫЙ режим). Пары: ${cfg.trading.pairs.map(newsMod.coinName).join(', ')}, свечи ${cfg.trading.timeframe_minutes} мин.`);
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
    await sleep(Math.min(cfg.trading.check_interval_seconds * (errors + 1), 600) * 1000);
  }
}

module.exports = { processCycle, newState, equity, statusText, benchPct };

if (require.main === module) {
  main().catch((e) => { console.error('Ошибка запуска:', e.message); process.exit(1); });
}
