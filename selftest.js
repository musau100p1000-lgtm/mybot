'use strict';
// САМОПРОВЕРКА: node selftest.js
// Гоняет бота на выдуманных ценах и выдуманных новостях (интернет не нужен) и проверяет,
// что код не ломается. Прибыль в этом тесте НИЧЕГО не значит.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ind = require('./indicators');
const { STRATEGIES, prepare } = require('./strategies');
const { simulate, stats, evaluateAll } = require('./backtest');
const news = require('./news');
const learning = require('./learning');
const bot = require('./bot');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));

// ---- 1. Индикаторы
const up = Array.from({ length: 60 }, (_, i) => 100 + i);
assert.strictEqual(Math.round(ind.rsi(up, 14)[59]), 100);
assert(ind.ema(up, 10)[9] !== null && ind.ema(up, 10)[8] === null);
assert(Math.abs(ind.sma([1, 2, 3, 4], 2)[3] - 3.5) < 1e-9);
assert(ind.highestPrev([1, 5, 2, 3], 2)[3] === 5);
const a = ind.atr(up.map((v) => v + 1), up.map((v) => v - 1), up, 14);
assert(a[59] > 0 && a[10] === null);
console.log('✔ индикаторы');

// ---- 2. Генератор выдуманных свечей
function mulberry32(s) {
  return function () {
    s |= 0; s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function makeCandles(seed, n, t0, start) {
  const rnd = mulberry32(seed);
  const g = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const out = [];
  let price = start;
  let drift = 0;
  for (let i = 0; i < n; i++) {
    if (i % 250 === 0) drift = (rnd() - 0.45) * 0.0016; // смена режима: рост или падение
    const o = price;
    const c = o * (1 + drift + 0.006 * g());
    const h = Math.max(o, c) * (1 + Math.abs(g()) * 0.002);
    const l = Math.min(o, c) * (1 - Math.abs(g()) * 0.002);
    out.push({ t: t0 + i * 3600, o, h, l, c, v: 100 });
    price = c;
  }
  return out;
}
const T0 = Math.floor(Date.UTC(2026, 0, 1) / 1000);
const pairs = ['XBTUSD', 'ETHUSD', 'SOLUSD'];
const series = {};
pairs.forEach((p, i) => { series[p] = makeCandles(100 + i, 2600, T0, 1000 * (i + 1)); });

// ---- 3. Стратегии и проверка на истории
const prepared = {};
for (const p of pairs) prepared[p] = prepare(series[p].slice(0, 720));
const names = Object.keys(STRATEGIES);
for (const name of names) {
  for (const p of pairs) {
    const tr = simulate(prepared[p], name, cfg);
    tr.forEach((t) => assert(Number.isFinite(t.net_pct), 'сделка с неверным числом'));
  }
}
const table = evaluateAll(prepared, cfg, names);
for (const name of names) assert(typeof table[name].approved === 'boolean');
assert.strictEqual(stats([]).n, 0);
console.log('✔ стратегии и проверка на истории:', names.map((n) => `${n}=${table[n].n}`).join(', '));

// ---- 4. Новости
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);
const rss = `<?xml version="1.0"?><rss><channel>
<item><title><![CDATA[Major exchange hacked, Bitcoin plunges]]></title><link>https://x.test/1</link><pubDate>${new Date(NOW - 3600e3).toUTCString()}</pubDate></item>
<item><title>Ethereum upgrade approved by developers</title><link>https://x.test/2</link><pubDate>${new Date(NOW - 1800e3).toUTCString()}</pubDate></item>
<item><title>Solana hack drained millions</title><link>https://x.test/3</link><pubDate>${new Date(NOW - 20 * 3600e3).toUTCString()}</pubDate></item>
<item><title>Apple releases new phone</title><link>https://x.test/4</link><pubDate>${new Date(NOW - 600e3).toUTCString()}</pubDate></item>
</channel></rss>`;
const atom = `<feed><entry><title>Ripple sued over token sales</title><link href="https://x.test/5"/><updated>${new Date(NOW - 600e3).toISOString()}</updated></entry></feed>`;
const items = [...news.parseFeed(rss), ...news.parseFeed(atom)];
assert.strictEqual(items.length, 5);
const cfgN = JSON.parse(JSON.stringify(cfg));
cfgN.trading.pairs = ['XBTUSD', 'ETHUSD', 'SOLUSD', 'XRPUSD'];
const an = news.analyzeItems(items, cfgN, NOW);
assert(an.blocks.XBTUSD > NOW, 'свежий взлом должен блокировать BTC');
assert(an.blocks.XRPUSD > NOW, 'иск против Ripple должен блокировать XRP (Atom)');
assert(!an.blocks.ETHUSD, 'позитивная новость не блокирует');
assert(!an.blocks.SOLUSD, 'старая (20 ч) новость не блокирует');
assert(an.score.ETHUSD > 0 && an.score.XBTUSD < 0);
console.log('✔ новостной фильтр (RSS и Atom, блокировки, оценка фона)');

// ---- 5. Полный цикл бота (смягчённый отбор, чтобы сделки точно происходили)
const cfgT = JSON.parse(JSON.stringify(cfg));
cfgT.trading.pairs = pairs;
Object.assign(cfgT.selection, { min_trades: 3, min_expectancy_pct: -100, min_profit_factor: 0, min_t_stat: -100, min_validation_trades: 0 });
cfgT.risk.max_drawdown_pct = 60;
cfgT.risk.max_daily_loss_pct = 50;
cfgT.risk.max_orders_per_day = 50;

function run(cfgX, blocks) {
  const state = bot.newState(cfgX);
  const logEvents = [];
  for (let k = 740; k < 2500; k++) {
    const data = {};
    for (const p of pairs) data[p] = { candles: series[p].slice(k - 719, k + 1) };
    const now = (T0 + k * 3600) * 1000;
    const nw = blocks ? { blocks: Object.fromEntries(Object.entries(blocks).map(([p, v]) => [p, now + v])), score: {}, fng: 50 } : null;
    logEvents.push(...bot.processCycle(state, cfgX, data, nw, now));
    assert(state.cash >= -1e-9, 'наличные не могут быть отрицательными');
    assert(Object.keys(state.positions).length <= cfgX.risk.max_concurrent, 'превышен лимит позиций');
    const prices = Object.fromEntries(pairs.map((p) => [p, series[p][k].c]));
    assert(Number.isFinite(bot.equity(state, prices)));
  }
  return { state, logEvents };
}
const r1 = run(cfgT, null);
assert(r1.state.trades.length > 0, 'должны быть сделки');
r1.state.trades.forEach((t) => assert(Number.isFinite(t.net_pct)));
const used = [...new Set(r1.state.trades.map((t) => t.strategy))];
console.log(`✔ полный цикл: сделок ${r1.state.trades.length}, стратегии в деле: ${used.join(', ')}, пар в сделках: ${[...new Set(r1.state.trades.map((t) => t.pair))].join(', ')}`);

const r2 = run(cfgT, { XBTUSD: 1e12 });
assert(r2.state.trades.every((t) => t.pair !== 'XBTUSD'), 'при новостном тормозе покупок BTC быть не должно');
assert(r2.state.stats.news_rejects >= 0);
console.log('✔ новостной тормоз реально блокирует покупки (BTC заблокирован, сделок по BTC нет)');

// ---- 6. Отчёт и статус
const prices = Object.fromEntries(pairs.map((p) => [p, series[p][2499].c]));
r1.state.last_prices = prices;
const rep = learning.buildReport(r1.state, cfgT, bot.equity(r1.state, prices), bot.benchPct(r1.state, prices));
assert(rep.includes('НЕДЕЛЬНЫЙ РАЗБОР'));
assert(bot.statusText(r1.state, cfgT).includes('СТАТУС'));
console.log('✔ отчёт и статус\n');
console.log(rep);
console.log('\nВСЕ ПРОВЕРКИ ПРОЙДЕНЫ ✅');
