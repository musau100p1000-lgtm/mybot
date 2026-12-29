'use strict';
// ГЛАВНЫЙ ФАЙЛ БОТА, версия 2 (виртуальная торговля, реальные деньги не используются).
//
//   node bot.js            — работать постоянно (для своего сервера)
//   node bot.js --once     — одна проверка и выход (так запускает GitHub)
//   node bot.js --status   — показать состояние
//   node bot.js --report   — показать недельный разбор (ничего не отправляет)

const fs = require('fs');
const path = require('path');
const { STRATEGIES, prepare, regimeOf } = require('./strategies');
const kbMod = require('./kb');
const { evaluateAll, stats } = require('./backtest');
const { sizeOrder, checkOrder, openHeat } = require('./risk');
const newsMod = require('./news');
const learning = require('./learning');
const telegram = require('./telegram');

const ROOT = __dirname;
const DATA_DIR = process.env.BOT_DATA_DIR || path.join(ROOT, 'data'); // BOT_DATA_DIR нужен только для тестов
const DAY_MS = 24 * 60 * 60 * 1000;
const f = (x, d = 2) => Number(x).toFixed(d);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
    tf: cfg.trading.timeframe_minutes,
    epoch: cfg.reset_epoch || 1,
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
    bench_pairs: (cfg.trading.universe && cfg.trading.universe.benchmark) || ['XBTUSD', 'ETHUSD'],
    universe: null,
    shadow: { pos: {}, trades: [] },
    stats: { news_rejects: 0, risk_rejects: 0 },
    last_learning_ms: Date.now(),
    last_heartbeat_ms: Date.now(),
  };
}

const tfList = (cfg) => (cfg.trading.timeframes && cfg.trading.timeframes.length ? cfg.trading.timeframes : [cfg.trading.timeframe_minutes]);
const tfLabel = (tf) => (tf === 60 ? '1ч' : tf === 240 ? '4ч' : tf === 1440 ? '1д' : tf + 'м');
function cfgForTf(cfg, tf) {
  const c = JSON.parse(JSON.stringify(cfg));
  c.trading.timeframe_minutes = tf;
  // На старших таймфреймах окно истории длиннее, а сделки крупнее и «шумнее»: фильтр требует больше доказательств
  if (c.selection_by_tf && c.selection_by_tf[String(tf)]) Object.assign(c.selection, c.selection_by_tf[String(tf)]);
  return c;
}
// Основной таймфрейм (первый в списке) хранит данные в data/state.json, остальные в data/state_<минуты>.json
const stateFile = (cfg, tf) => path.join(DATA_DIR, tf === tfList(cfg)[0] ? 'state.json' : `state_${tf}.json`);

function loadState(cfg, tf = cfg.trading.timeframe_minutes) {
  const file = stateFile(cfg, tf);
  if (fs.existsSync(file)) {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    const epoch = cfg.reset_epoch || 1;
    if (s.version === 2 && (s.epoch || 1) === epoch) { s.tf = tf; return s; }
    // Версия или профиль настроек изменились: старое сохраняем в архив и начинаем с чистого листа
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.renameSync(file, file.replace(/\.json$/, `_backup_epoch${s.epoch || 1}.json`));
  }
  return newState(cfgForTf(cfg, tf));
}

function saveState(state, cfg) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const file = stateFile(cfg, state.tf || cfg.trading.timeframe_minutes);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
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
  const bp = state.bench_pairs || ['XBTUSD', 'ETHUSD'];
  const rel = bp.filter((p) => state.bench[p] && prices[p]).map((p) => prices[p] / state.bench[p] - 1);
  return rel.length ? (rel.reduce((a, b) => a + b, 0) / rel.length) * 100 : 0;
}

function openPosition(state, cfg, pair, name, ep, sl, tp, notional, now, ctx, heat) {
  const fee = notional * (cfg.trading.fee_pct / 100);
  const qty = (notional - fee) / ep;
  state.cash -= notional;
  state.day.orders += 1;
  state.positions[pair] = {
    strategy: name, entry_price: ep, qty, spent: notional, sl, tp,
    entry_time: new Date(now).toISOString(), last_price: ep,
    news_score: ctx.news_score, fng: ctx.fng, heat: heat || 0, trust: ctx.trust || null,
  };
  const S = STRATEGIES[name];
  return {
    type: 'open',
    text: `🟢 ВИРТУАЛЬНАЯ ПОКУПКА ${newsMod.coinName(pair)}\nСтратегия: ${S.label}\nЦена: ${f(ep, 4)}, сумма: ${f(notional)}${ctx.trust ? (ctx.trust === 'confirmed' ? ' (стратегия подтверждена)' : ' (пробная, половина риска)') : ''}\nСтоп-лосс: ${f(sl, 4)}, цель: ${f(tp, 4)}`,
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

function netPct(cfg, ep, exitPx) {
  const fee = cfg.trading.fee_pct / 100;
  const slip = cfg.trading.slippage_pct / 100;
  return ((1 - fee) * (1 - fee) * ((exitPx * (1 - slip)) / ep) - 1) * 100;
}

// ТЕНЕВАЯ ТОРГОВЛЯ: каждая стратегия по каждой монете торгует «понарошку» маленькой виртуальной ставкой,
// независимо от того, допущена она или нет. Деньги счёта не затрагиваются. Это живая проверка вперёд:
// по ней видно, правда ли стратегия работает прямо сейчас, а не только на истории.
function updateShadow(state, cfg, info, getPrep, names, now, replay, tfMs) {
  const sh = state.shadow;
  const kb = kbMod.ensure(state);
  const slip = cfg.trading.slippage_pct / 100;
  for (const p of Object.keys(info)) {
    const x = info[p].isNew ? getPrep(p) : null;
    for (const name of names) {
      const S = STRATEGIES[name];
      const key = name + '|' + p;
      let pos = sh.pos[key];
      if (pos) {
        let reason = null;
        let px = info[p].price;
        const bar = info[p].lastBar;
        if (replay) {
          if (pos.t <= bar.t * 1000) {
            if (bar.l <= pos.sl) { reason = 'stop_loss'; px = pos.sl; }
            else if (bar.h >= pos.tp) { reason = 'take_profit'; px = pos.tp; }
          }
        } else if (px <= pos.sl) reason = 'stop_loss';
        else if (px >= pos.tp) reason = 'take_profit';
        if (!reason) {
          if (now - pos.t >= S.max_hold * tfMs) reason = 'time_exit';
          else if (x && S.exit(x, x.n - 1)) reason = 'signal_exit';
        }
        if (reason) {
          const r = netPct(cfg, pos.ep, px);
          sh.trades.push({ s: name, p, r, k: reason, g: pos.regime || 'na' });
          kbMod.record(kb, name, pos.regime || 'na', p, r); // запись в постоянную память
          delete sh.pos[key];
          pos = null;
        }
      }
      if (!pos && x && !((state.blocks || {})[p] > now)) {
        const i = x.n - 1;
        if (S.signal(x, i)) {
          const ep = info[p].price * (1 + slip);
          const sl = ep - S.sl_atr * x.atr[i];
          if (sl > 0) sh.pos[key] = { ep, sl, tp: ep + S.tp_atr * x.atr[i], t: now, regime: regimeOf(x, i) };
        }
      }
    }
  }
  if (sh.trades.length > 3000) sh.trades = sh.trades.slice(-3000);
}

function processCycle(state, cfg, data, news, now, opts) {
  state.shadow = state.shadow || { pos: {}, trades: [] };
  const replay = !!(opts && opts.replay); // режим «проиграть пропущенный час задним числом»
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
    const lastBar = closed[closed.length - 1];
    info[p] = {
      price: replay ? lastBar.c : c[c.length - 1].c, closed, candleTime, lastBar,
      isNew: !(state.last_candle[p] >= candleTime),
    };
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
    let price = info[p].price;
    let reason = null;
    const bar = info[p].lastBar;
    if (replay) {
      // свеча целиком в прошлом: стоп и цель проверяем по её минимуму и максимуму (стоп приоритетнее)
      if (Date.parse(pos.entry_time) <= bar.t * 1000) {
        if (bar.l <= pos.sl) { reason = 'stop_loss'; price = pos.sl; }
        else if (bar.h >= pos.tp) { reason = 'take_profit'; price = pos.tp; }
      }
    } else if (price <= pos.sl) reason = 'stop_loss';
    else if (price >= pos.tp) reason = 'take_profit';
    if (!reason) {
      if (now - Date.parse(pos.entry_time) >= S.max_hold * tfMs) reason = 'time_exit';
      else if (info[p].isNew) {
        const x = getPrep(p);
        if (S.exit(x, x.n - 1)) reason = 'signal_exit';
      }
    }
    if (reason) events.push(closePosition(state, cfg, p, price, now, reason));
  }

  updateShadow(state, cfg, info, getPrep, names, now, replay, tfMs);

  // Переоценка стратегий на свежей истории (раз в новую свечу)
  if (!state.eval || pairs.some((p) => info[p].isNew)) {
    const prepared = {};
    for (const p of pairs) prepared[p] = getPrep(p);
    const table = evaluateAll(prepared, cfg, names);
    // Живая (теневая) проверка весомее истории. Берём ВСЮ накопленную память, а не только последние 30 дней:
    // хорошие живые результаты допускают стратегию, стабильно плохие отзывают допуск.
    const kb = kbMod.ensure(state);
    const SH = cfg.selection;
    const shN = SH.shadow_min_trades ?? 30;
    const shT = SH.shadow_min_t ?? 1.5;
    for (const name of names) {
      const e = table[name];
      const sst = kbMod.aggStats(kb.s[name]);
      e.liveN = sst.n; e.liveMean = sst.mean; e.liveT = sst.t; e.livePf = sst.pf;
      e.approvedBy = e.approved ? 'history' : null;
      if (sst.n >= shN) {
        if (sst.mean < 0) { if (e.approved) e.approvedBy = 'veto'; e.approved = false; }
        else if (!e.approved && sst.mean >= SH.min_expectancy_pct && sst.t >= shT && sst.pf >= SH.min_profit_factor) { e.approved = true; e.approvedBy = 'live'; }
      }
      // Уровень доверия: «подтверждена» (история и живые данные согласны) торгует полным риском, «пробная» половинным
      e.trust = e.approved ? (e.liveN >= shN && e.liveMean > 0 ? 'confirmed' : 'probation') : null;
    }
    const sig = (t) => names.filter((n) => t[n].approved).map((n) => n + ':' + t[n].trust).join(',');
    const before = state.eval ? state.eval.sig : null;
    const after = sig(table);
    state.eval = { time: new Date(now).toISOString(), table, sig: after };
    if (before === null || before !== after) {
      const lab = names.filter((n) => table[n].approved).map((n) => `${STRATEGIES[n].label} (${table[n].trust === 'confirmed' ? 'подтверждена' : 'пробная'})`);
      const text = `📚 Допущены к торговле: ${lab.length ? lab.join(', ') : 'никто (бот остаётся в деньгах)'}`;
      kbMod.note(state.kb, text, now);
      events.push({ type: 'info', text });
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

  // Режим BTC: если он в нисходящем тренде, весь риск уменьшается (альткоины падают вместе с ним)
  let btcDown = false;
  if (info.XBTUSD) { const xb = getPrep('XBTUSD'); btcDown = regimeOf(xb, xb.n - 1) === 'down'; }

  // Поиск входов: только на новой закрытой свече. Среди допущенных стратегий выбираем ту, что лучше
  // всего показала себя именно в ТЕКУЩЕМ режиме этой монеты (память), а если данных мало, по общему рейтингу.
  const cands = [];
  for (const p of pairs) {
    if (!info[p].isNew || state.positions[p]) continue;
    const x = getPrep(p);
    const i = x.n - 1;
    const regime = regimeOf(x, i);
    for (const name of names) {
      const e = state.eval.table[name];
      if (!e.approved || (state.suspended[name] || 0) > now) continue;
      if (!STRATEGIES[name].signal(x, i)) continue;
      const rs = kbMod.aggStats(state.kb.sr[name + '|' + regime]);
      if (rs.n >= 15 && rs.mean < 0) { state.stats.regime_skips = (state.stats.regime_skips || 0) + 1; continue; } // в этом режиме стратегия не работает
      cands.push({ p, name, score: rs.n >= 10 ? rs.t : e.score, x, i, trust: e.trust });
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
    const mult = (c.trust === 'confirmed' ? 1 : (R.probation_mult ?? 0.5)) * (btcDown ? (R.downtrend_mult ?? 0.5) : 1);
    const notional = sizeOrder(state, cfg, eqNow, ep, sl, mult);
    const heat = ((notional * (ep - sl)) / ep / eqNow) * 100;
    const verdict = checkOrder(state, cfg, { pair: c.p, notional, heat }, eqNow, now);
    if (!verdict.pass) {
      if (verdict.reasons.includes('тревожная новость')) state.stats.news_rejects += 1;
      else state.stats.risk_rejects += 1;
      continue;
    }
    done.add(c.p);
    events.push(openPosition(state, cfg, c.p, c.name, ep, sl, tp, notional, now,
      { news_score: (state.news_score || {})[c.p] ?? 0, fng: state.fng, trust: c.trust }, heat));
  }

  for (const p of pairs) state.last_candle[p] = Math.max(state.last_candle[p] || 0, info[p].candleTime);
  state.last_prices = prices;
  return events;
}

// Если бот не запускался несколько часов (GitHub запускает расписание нерегулярно),
// проигрываем пропущенные закрытые свечи по порядку, как будто бот был включён всё время.
// Самую свежую закрытую свечу не трогаем: её обработает обычный шаг по живой цене.
function replayMissed(state, cfg, full) {
  const times = new Set();
  for (const p of Object.keys(full)) {
    const last = state.last_candle[p];
    if (last == null) continue;
    full[p].slice(0, -1).filter((b) => b.t > last).slice(0, -1).slice(-72).forEach((b) => times.add(b.t));
  }
  const events = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    const data = {};
    for (const p of Object.keys(full)) {
      const c = full[p];
      const idx = c.findIndex((b) => b.t === t);
      if (idx < 0 || idx + 1 >= c.length) continue;
      data[p] = { candles: c.slice(Math.max(0, idx + 2 - 720), idx + 2) };
    }
    if (!Object.keys(data).length) continue;
    events.push(...processCycle(state, cfg, data, null, (t + cfg.trading.timeframe_minutes * 60) * 1000, { replay: true }));
  }
  return events;
}

function statusText(state, cfg, label = '') {
  const prices = state.last_prices || {};
  const eq = equity(state, prices);
  const start = cfg.trading.start_capital;
  const names = cfg.strategies_enabled || Object.keys(STRATEGIES);
  const approved = state.eval ? names.filter((n) => state.eval.table[n].approved).map((n) => `${STRATEGIES[n].label} (${state.eval.table[n].trust === 'confirmed' ? 'подтверждена' : 'пробная'})`) : [];
  const w = state.trades.filter((t) => t.profit_usd > 0).length;
  const lines = [
    `📊 СТАТУС${label ? ' [' + label + ']' : ''} (виртуальный счёт)`,
    `Капитал: ${f(eq)} (старт ${f(start)}, ${sign(((eq - start) / start) * 100)}%). Для сравнения, простое удержание корзины: ${sign(benchPct(state, prices))}%`,
    `Закрытых сделок: ${state.trades.length}, выигрышных: ${w}`,
    Object.keys(state.positions).length
      ? 'Открыто: ' + Object.entries(state.positions).map(([p, pos]) => `${newsMod.coinName(p)} (${STRATEGIES[pos.strategy].label})`).join(', ')
      : 'Открытых позиций нет',
    `Допущены стратегии: ${approved.length ? approved.join(', ') : 'никто (бот в деньгах)'}`,
    `Монет под наблюдением: ${Object.keys(state.last_prices || {}).length}${Object.keys(state.last_prices || {}).length ? ' (' + Object.keys(state.last_prices).map((p) => newsMod.coinName(p)).join(', ') + ')' : ''}`,
    `Тест всех стратегий «в тени»: ${(state.shadow ? state.shadow.trades.length : 0)} сделок, открыто ${(state.shadow ? Object.keys(state.shadow.pos).length : 0)} (деньги счёта не затронуты)`,
  ];
  if (state.fng != null) lines.push(`Индекс страха и жадности: ${state.fng}`);
  if (state.paused_until && state.paused_until > Date.now()) lines.push('⏸ Пауза после просадки');
  const blocked = Object.entries(state.blocks || {}).filter(([, t]) => t > Date.now()).map(([p]) => newsMod.coinName(p));
  if (blocked.length) lines.push(`Новостной тормоз: ${blocked.join(', ')}`);
  return lines.join('\n');
}

// ---------- Работа с биржей (только публичные цены, ключи не нужны) ----------

const SKIP_BASES = new Set(['USDT', 'USDC', 'DAI', 'PYUSD', 'USDG', 'TUSD', 'USDD', 'EURT', 'EURC', 'EUR', 'GBP', 'AUD', 'CAD', 'JPY', 'CHF', 'AED', 'USD']);

// Выбирает самые ликвидные пары к доллару: без стейблкоинов, фиатных пар и «заблокированных» вариантов.
function selectUniverse(assetPairs, tickers, cfg) {
  const U = cfg.trading.universe;
  const rows = [];
  for (const [key, a] of Object.entries(assetPairs)) {
    if (a.status && a.status !== 'online') continue;
    if (!/^Z?USD$/.test(a.quote || '')) continue;
    const alt = a.altname;
    if (!alt || !alt.endsWith('USD')) continue;
    const base = alt.slice(0, -3);
    if (SKIP_BASES.has(base) || base.includes('.')) continue;
    const t = tickers[key] || tickers[alt];
    if (!t || !t.v || !t.c) continue;
    const vol = Number(t.v[1]) * Number(t.c[0]);
    if (!(vol >= U.min_volume_usd)) continue;
    rows.push({ pair: alt, vol });
  }
  rows.sort((x, y) => y.vol - x.vol);
  const chosen = rows.slice(0, U.top_n).map((r) => r.pair);
  for (const p of U.always_include || []) if (!chosen.includes(p)) chosen.push(p);
  return chosen;
}

async function krakenGet(pathAndQuery) {
  const res = await fetch('https://api.kraken.com/0/public/' + pathAndQuery, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = await res.json();
  if (j.error && j.error.length) throw new Error(j.error.join(', '));
  return j.result;
}

// Список пар обновляем раз в сутки. Если биржа не ответила, берём прошлый список или список из config.json.
async function getPairs(cfg, state, now) {
  const U = cfg.trading.universe;
  if (!U || U.mode !== 'auto') return cfg.trading.pairs;
  if (state.universe && now - state.universe.t < (U.refresh_hours || 24) * 3600 * 1000) return state.universe.pairs;
  try {
    const [assetPairs, tickers] = await Promise.all([krakenGet('AssetPairs'), krakenGet('Ticker')]);
    const pairs = selectUniverse(assetPairs, tickers, cfg);
    if (pairs.length < 3) throw new Error('слишком короткий список пар');
    state.universe = { t: now, pairs };
    console.log('Выбраны пары: ' + pairs.join(', '));
    return pairs;
  } catch (e) {
    console.error('Не удалось обновить список пар: ' + e.message);
    return (state.universe && state.universe.pairs) || cfg.trading.pairs;
  }
}

async function fetchCandles(cfg, pair) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${cfg.trading.timeframe_minutes}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('Биржа ответила HTTP ' + res.status);
  const data = await res.json();
  if (data.error && data.error.length) throw new Error(data.error.join(', '));
  const key = Object.keys(data.result).find((k) => k !== 'last');
  return data.result[key].map((c) => ({ t: c[0], o: +c[1], h: +c[2], l: +c[3], c: +c[4], v: +c[6] }));
}

// Сообщение, если между запусками был большой перерыв (GitHub иногда пропускает расписание).
function gapNotice(lastMs, now, thresholdHours = 12) {
  if (!lastMs) return null;
  const h = (now - lastMs) / 3600000;
  if (h < thresholdHours) return null;
  return `⏰ Между запусками был перерыв около ${Math.round(h)} ч (расписание GitHub пропустило запуски). Пропущенные свечи проиграны, стопы и цели проверены по минимумам и максимумам.`;
}

// Необязательный внешний контроль (healthchecks.io): если бот перестанет присылать «я жив», сервис напишет вам сам.
async function ping(suffix = '') {
  const url = (process.env.HEALTHCHECK_URL || '').trim();
  if (!url) return;
  try { await fetch(url + suffix, { signal: AbortSignal.timeout(10000) }); } catch (e) { console.error('Healthcheck недоступен:', e.message); }
}

// Один таймфрейм: скачать свечи, проиграть пропущенное, выполнить шаг. Возвращает тексты сообщений.
async function runTimeframe(cfgTf, state, pairList, news, now) {
  const tf = cfgTf.trading.timeframe_minutes;
  const data = {};
  const failed = [];
  const gap = (cfgTf.trading.universe && cfgTf.trading.universe.request_gap_ms) ?? 800;
  for (const p of pairList) {
    try {
      const c = await fetchCandles(cfgTf, p);
      if (c.length >= 250) data[p] = { candles: c };
      else failed.push(`${p}: мало свечей`);
    } catch (e) { failed.push(`${p}: ${e.message}`); }
    await sleep(gap); // биржа ограничивает частоту запросов
  }
  if (!Object.keys(data).length) throw new Error(`[${tfLabel(tf)}] не удалось получить цены: ` + failed.join('; '));
  if (failed.length) console.error(`[${tfLabel(tf)}] часть пар недоступна: ` + failed.join('; '));

  const full = Object.fromEntries(Object.entries(data).map(([p, d]) => [p, d.candles]));
  const missed = replayMissed(state, cfgTf, full);
  if (missed.length) console.log(`[${tfLabel(tf)}] проиграно пропущенных событий: ${missed.length}`);
  const events = missed.concat(processCycle(state, cfgTf, data, news, now));
  state.last_run_ms = now;
  return events.map((e) => `[${tfLabel(tf)}] ${e.text}`);
}

// Полный проход по всем таймфреймам. Возвращает все состояния (для тестов и отчётов).
async function liveCycle(cfg) {
  const now = Date.now();
  const tfs = tfList(cfg);
  const states = {};
  for (const tf of tfs) states[tf] = loadState(cfg, tf);
  const main = states[tfs[0]];
  const out = [];

  const gapText = gapNotice(main.last_run_ms, now);
  if (gapText) out.push(gapText);

  // Общие для всех таймфреймов данные: список монет и новости (проверяем не чаще раза в N минут, иначе HTTP 429)
  const pairList = await getPairs(cfg, main, now);
  let news = null;
  const everyMs = (cfg.news.check_every_minutes || 30) * 60 * 1000;
  if (cfg.news.enabled && now - (main.news_last_ms || 0) >= everyMs) {
    main.news_last_ms = now;
    try { news = await newsMod.check(cfg, main, now, pairList); } catch (e) { console.error('Новости недоступны:', e.message); }
    if (news) for (const n of news.notices) out.push(n);
  }

  const errors = [];
  let mainFailed = false;
  for (const tf of tfs) {
    const st = states[tf];
    // старшие таймфреймы обновляем не чаще раза в ~50 минут: новые свечи появляются редко
    if (tf !== tfs[0] && now - (st.last_run_ms || 0) < 50 * 60 * 1000) continue;
    const cfgTf = cfgForTf(cfg, tf);
    const newsFor = tf === tfs[0] ? news : { blocks: main.blocks, score: main.news_score, fng: main.fng, notices: [] };
    try {
      out.push(...(await runTimeframe(cfgTf, st, pairList, newsFor, now)));
    } catch (e) {
      console.error(e.message);
      errors.push(e.message);
      if (tf === tfs[0]) mainFailed = true;
    }
    saveState(st, cfg);
  }

  // Ежедневный статус и недельный разбор: по всем таймфреймам сразу
  if (now - main.last_heartbeat_ms >= DAY_MS) {
    main.last_heartbeat_ms = now;
    out.push('💓 Бот работает.\n\n' + tfs.map((tf) => statusText(states[tf], cfgForTf(cfg, tf), tfLabel(tf))).join('\n\n'));
  }
  if (now - main.last_learning_ms >= cfg.learning.report_interval_days * DAY_MS) {
    main.last_learning_ms = now;
    for (const tf of tfs) {
      const st = states[tf];
      const prices = st.last_prices || {};
      out.push(learning.buildReport(st, cfgForTf(cfg, tf), equity(st, prices), benchPct(st, prices), tfLabel(tf)));
    }
  }
  for (const tf of tfs) saveState(states[tf], cfg);

  for (const t of out) await telegram.send(t);
  if (mainFailed) { await ping('/fail'); throw new Error(errors.join(' | ')); } // основной таймфрейм не обработан: запуск считается неудачным
  await ping();
  return states;
}

async function main() {
  loadEnv();
  const cfg = loadConfig();
  const args = process.argv.slice(2);
  const tfs = tfList(cfg);

  if (args.includes('--status')) {
    for (const tf of tfs) console.log(statusText(loadState(cfg, tf), cfgForTf(cfg, tf), tfLabel(tf)) + '\n');
    return;
  }
  if (args.includes('--report')) {
    for (const tf of tfs) {
      const st = loadState(cfg, tf);
      const prices = st.last_prices || {};
      console.log(learning.buildReport(st, cfgForTf(cfg, tf), equity(st, prices), benchPct(st, prices), tfLabel(tf)) + '\n');
    }
    return;
  }
  if (args.includes('--once')) {
    const states = await liveCycle(cfg);
    console.log('Проверка выполнена.\n');
    for (const tf of tfs) console.log(statusText(states[tf], cfgForTf(cfg, tf), tfLabel(tf)) + '\n');
    return;
  }

  let running = true;
  const stop = () => { running = false; console.log('Остановлено.'); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await telegram.send(`🚀 Бот v4 запущен (ВИРТУАЛЬНЫЙ режим). Таймфреймы: ${tfs.map(tfLabel).join(', ')}.`);
  let errors = 0;
  while (running) {
    try {
      await liveCycle(cfg);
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

module.exports = { processCycle, replayMissed, selectUniverse, benchPct, newState, equity, statusText, gapNotice, cfgForTf, tfList, tfLabel, stateFile, loadState, saveState, liveCycle };

if (require.main === module) {
  main().catch((e) => { console.error('Ошибка запуска:', e.message); process.exit(1); });
}
