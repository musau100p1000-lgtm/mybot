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

// ---- 4б. Выбор пар (имитация ответов Kraken) и поиск разных монет в новостях
const fakeAssets = {
  XXBTZUSD: { altname: 'XBTUSD', quote: 'ZUSD', status: 'online' },
  XETHZUSD: { altname: 'ETHUSD', quote: 'ZUSD', status: 'online' },
  SOLUSD: { altname: 'SOLUSD', quote: 'ZUSD', status: 'online' },
  XDGUSD: { altname: 'XDGUSD', quote: 'ZUSD', status: 'online' },
  USDTZUSD: { altname: 'USDTUSD', quote: 'ZUSD', status: 'online' },
  ZEURZUSD: { altname: 'EURUSD', quote: 'ZUSD', status: 'online' },
  'DOT.SUSD': { altname: 'DOT.SUSD', quote: 'ZUSD', status: 'online' },
  SHIBEUR: { altname: 'SHIBEUR', quote: 'ZEUR', status: 'online' },
  TINYUSD: { altname: 'TINYUSD', quote: 'ZUSD', status: 'online' },
  OLDUSD: { altname: 'OLDUSD', quote: 'ZUSD', status: 'cancel_only' },
  'XBTUSD.d': { altname: 'XBTUSD.d', quote: 'ZUSD', status: 'online' },
};
const tk = (vol, price) => ({ v: ['0', String(vol)], c: [String(price), '1'] });
const fakeTickers = {
  XXBTZUSD: tk(1000, 50000), XETHZUSD: tk(20000, 3000), SOLUSD: tk(300000, 100), XDGUSD: tk(50e6, 0.2),
  USDTZUSD: tk(1e9, 1), ZEURZUSD: tk(1e8, 1.1), 'DOT.SUSD': tk(1e6, 8), SHIBEUR: tk(1e12, 0.00001),
  TINYUSD: tk(10, 1), OLDUSD: tk(1e9, 1), 'XBTUSD.d': tk(1e6, 5e4),
};
const cfgU = JSON.parse(JSON.stringify(cfg));
cfgU.trading.universe.top_n = 3;
const chosenU = bot.selectUniverse(fakeAssets, fakeTickers, cfgU);
assert.deepStrictEqual(chosenU.slice().sort(), ['ETHUSD', 'SOLUSD', 'XBTUSD'], 'выбор пар: ' + chosenU.join());
cfgU.trading.universe.top_n = 4;
assert(bot.selectUniverse(fakeAssets, fakeTickers, cfgU).includes('XDGUSD'), 'DOGE должен войти при top_n=4');
for (const bad of ['USDTUSD', 'EURUSD', 'DOT.SUSD', 'SHIBEUR', 'TINYUSD', 'OLDUSD', 'XBTUSD.d']) assert(!chosenU.includes(bad), 'не должно попасть: ' + bad);
const cfgM = JSON.parse(JSON.stringify(cfg));
cfgM.trading.pairs = ['XBTUSD', 'XDGUSD', 'DOTUSD', 'ONEUSD'];
const itemsM = [
  { title: 'Dogecoin exchange hack drains funds', link: 'a', date: NOW - 60e3 },
  { title: 'Polkadot bridge exploited', link: 'b', date: NOW - 60e3 },
  { title: 'One more reason to be careful, says analyst', link: 'c', date: NOW - 60e3 },
];
const anM = news.analyzeItems(itemsM, cfgM, NOW);
assert(anM.blocks.XDGUSD > NOW && anM.blocks.DOTUSD > NOW, 'новости про DOGE и DOT должны блокировать их пары');
assert(!anM.blocks.ONEUSD, 'обычное слово «one» не должно считаться монетой');
const st0 = bot.newState(cfg);
st0.bench = { XBTUSD: 100, ETHUSD: 100, SOLUSD: 1 };
assert(Math.abs(bot.benchPct(st0, { XBTUSD: 110, ETHUSD: 130, SOLUSD: 50 }) - 20) < 1e-9, 'бенчмарк = только BTC и ETH');
console.log('✔ выбор ликвидных пар (без стейблкоинов, фиата и закрытых пар) и поиск разных монет в новостях');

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

// ---- 5б. Редкие запуски: бот включается раз в 6 часов и проигрывает пропущенное
function runSparse(cfgX, every) {
  const state = bot.newState(cfgX);
  for (let k = 740; k < 2500; k += every) {
    const full = {};
    const data = {};
    for (const p of pairs) { full[p] = series[p].slice(k - 719, k + 1); data[p] = { candles: full[p] }; }
    const now = (T0 + k * 3600) * 1000;
    bot.replayMissed(state, cfgX, full);
    bot.processCycle(state, cfgX, data, null, now);
    assert(state.cash >= -1e-9);
  }
  return state;
}
const sparse = runSparse(cfgT, 6);
const dense = r1.state.trades.length;
assert(sparse.trades.length > 0, 'при редких запусках сделки тоже должны быть');
const ratio = sparse.trades.length / dense;
assert(ratio > 0.6 && ratio < 1.4, `при редких запусках число сделок должно быть близким (${sparse.trades.length} против ${dense})`);
console.log(`✔ редкие запуски (раз в 6 ч) с проигрыванием пропущенного: сделок ${sparse.trades.length} против ${dense} при запуске каждый час`);

// ---- 5в. Новости: хорошая новость со словом «stolen» не должна тормозить покупки
const cfgS = JSON.parse(JSON.stringify(cfg));
cfgS.trading.pairs = ['XBTUSD', 'ETHUSD', 'SOLUSD', 'XRPUSD', 'ADAUSD'];
const good = news.analyzeItems([{ title: 'Singapore police, Tether recover $3.8M in stolen crypto in 6 hours', link: 'g', date: NOW - 60e3 }], cfgS, NOW);
assert.strictEqual(Object.keys(good.blocks).length, 0, 'возврат украденного не должен блокировать покупки');
const bad = news.analyzeItems([{ title: 'Tether exchange hacked, funds stolen', link: 'b', date: NOW - 60e3 }], cfgS, NOW);
assert.strictEqual(Object.keys(bad.blocks).length, 5, 'настоящий взлом должен блокировать');
console.log('✔ новости: возврат украденного не тормозит, взлом тормозит');

// ---- 5г. Теневая торговля: идёт даже когда ни одна стратегия не допущена
function runStrict(n) {
  const state = bot.newState(cfg);
  for (let k = 740; k < 740 + n; k++) {
    const data = {};
    for (const p of pairs) data[p] = { candles: series[p].slice(k - 719, k + 1) };
    bot.processCycle(state, cfg, data, null, (T0 + k * 3600) * 1000);
  }
  return state;
}
const strict = runStrict(1700);
assert(strict.shadow.trades.length > 20, 'в тени должны идти сделки, даже если на счёте их нет');
assert(strict.shadow.trades.every((t) => Number.isFinite(t.r)));
console.log(`✔ теневая торговля: в тени ${strict.shadow.trades.length} сделок, на счёте ${strict.trades.length}`);

// допуск и отзыв по живым данным
const mk = (name, mean) => Array.from({ length: 40 }, (_, i) => ({ s: name, p: 'XBTUSD', r: mean + (i % 2 ? 0.4 : -0.4), k: 'x' }));
const sPromote = bot.newState(cfg);
sPromote.shadow.trades = mk('breakout', 1.0);
const dataLast = {};
for (const p of pairs) dataLast[p] = { candles: series[p].slice(2500 - 720, 2500) };
bot.processCycle(sPromote, cfg, dataLast, null, (T0 + 2499 * 3600) * 1000);
assert.strictEqual(sPromote.eval.table.breakout.approved, true, 'хорошие живые результаты должны допустить стратегию');
assert.strictEqual(sPromote.eval.table.breakout.approvedBy, 'live');
const sVeto = bot.newState(cfgT);
sVeto.shadow.trades = mk('breakout', -1.0);
bot.processCycle(sVeto, cfgT, dataLast, null, (T0 + 2499 * 3600) * 1000);
assert.strictEqual(sVeto.eval.table.breakout.approved, false, 'плохие живые результаты должны отозвать допуск');
console.log('✔ живая проверка допускает хорошие стратегии и отзывает плохие');

// ---- 5д. Память, режимы, уровни доверия, лимиты риска, Telegram
const kbm = require('./kb');
const riskm = require('./risk');
const tg = require('./telegram');
const { regimeOf } = require('./strategies');
const totalKb = Object.values(r1.state.kb.s).reduce((a, g) => a + g.n, 0);
assert.strictEqual(totalKb, r1.state.shadow.trades.length, 'память должна совпадать с числом теневых сделок');
const aggT = kbm.aggStats({ n: 4, sum: 4, sq: 5, g: 4, l: 0 });
assert(Math.abs(aggT.mean - 1) < 1e-9 && aggT.pf === 99);
assert(Object.keys(r1.state.kb.sr).some((k) => !k.endsWith('|na')), 'память должна различать режимы рынка');
const upSeries = prepare(Array.from({ length: 400 }, (_, i) => ({ t: i, o: 100 + i, h: 101 + i, l: 99 + i, c: 100 + i, v: 1 })));
assert.strictEqual(regimeOf(upSeries, 399), 'up');
const dnSeries = prepare(Array.from({ length: 400 }, (_, i) => ({ t: i, o: 500 - i, h: 501 - i, l: 499 - i, c: 500 - i, v: 1 })));
assert.strictEqual(regimeOf(dnSeries, 399), 'down');
console.log('✔ постоянная память (итоги по стратегиям и режимам) и определение режима рынка');

const stR = bot.newState(cfg);
stR.cash = 100;
const base = riskm.sizeOrder(stR, cfg, 100, 100, 90, 1);
const half = riskm.sizeOrder(stR, cfg, 100, 100, 90, 0.5);
assert(Math.abs(base - 10) < 1e-9 && Math.abs(half - 5) < 1e-9, 'пробная стратегия торгует половиной риска: ' + base + ' / ' + half);
stR.positions.XBTUSD = { heat: 2.9 };
stR.day = { date: 'x', start_equity: 100, orders: 0, notified: false };
const tiny = riskm.sizeOrder(stR, cfg, 100, 100, 90, 1);
assert(tiny < cfg.risk.min_order_usd, 'при почти исчерпанном суммарном риске новая позиция должна быть мизерной');
assert(!riskm.checkOrder(stR, cfg, { pair: 'ETHUSD', notional: 10, heat: 1 }, 100, 0).pass, 'превышение суммарного риска должно отклоняться');
const stP = bot.newState(cfgT);
const dP = {};
for (const p of pairs) dP[p] = { candles: series[p].slice(2500 - 720, 2500) };
bot.processCycle(stP, cfgT, dP, null, (T0 + 2499 * 3600) * 1000);
const tr = Object.values(stP.eval.table).filter((e) => e.approved).map((e) => e.trust);
assert(tr.length > 0 && tr.every((t) => t === 'probation'), 'без живых данных допуск только «пробный»');
assert.strictEqual(sPromote.eval.table.breakout.trust, 'confirmed', 'история и живые данные согласны: «подтверждена»');
console.log('✔ уровни доверия (пробная = половина риска) и лимит суммарного риска');

// маленький счёт: подъём до минимального ордера только если риск допустим
const stT = bot.newState(cfg);
stT.cash = 10;
stT.day = { date: 'x', start_equity: 10, orders: 0, notified: false };
assert(Math.abs(riskm.sizeOrder(stT, cfg, 10, 100, 96, 1) - 5) < 1e-9, 'стоп 4%: подъём до минимального ордера 5, риск 2% счёта');
assert.strictEqual(riskm.sizeOrder(stT, cfg, 10, 100, 90, 1), 0, 'стоп 10%: минимальный ордер дал бы риск 5% счёта, сделка пропускается');
console.log('✔ маленький счёт: подъём до минимального ордера Bybit и отказ, если риск слишком велик');

// согласованность: размер от sizeOrder не должен отклоняться по лимитам размера
for (const eqv of [10, 9.5, 8.5, 25, 100]) {
  for (const sd of [0.01, 0.02, 0.04]) {
    const st2 = bot.newState(cfg);
    st2.cash = eqv;
    st2.day = { date: 'x', start_equity: eqv, orders: 0, notified: false };
    const n = riskm.sizeOrder(st2, cfg, eqv, 100, 100 * (1 - sd), 0.5);
    if (n > 0) {
      const v = riskm.checkOrder(st2, cfg, { pair: 'XBTUSD', notional: n, heat: ((n * sd) / eqv) * 100 }, eqv, 0);
      assert(v.pass, `размер ${n} при счёте ${eqv} и стопе ${sd * 100}% отклонён: ${v.reasons.join()}`);
    }
  }
}
console.log('✔ расчёт размера и проверки риска согласованы между собой');

const longText = Array.from({ length: 400 }, (_, i) => 'строка ' + i).join('\n');
const parts = tg.split(longText, 1000);
assert(parts.length > 1 && parts.every((x) => x.length <= 1000) && parts.join('\n') === longText);
console.log('✔ длинные сообщения режутся на части для Telegram');

// ---- 6. Отчёт и статус
const prices = Object.fromEntries(pairs.map((p) => [p, series[p][2499].c]));
r1.state.last_prices = prices;
const rep = learning.buildReport(r1.state, cfgT, bot.equity(r1.state, prices), bot.benchPct(r1.state, prices));
assert(rep.includes('НЕДЕЛЬНЫЙ РАЗБОР'));
assert(bot.statusText(r1.state, cfgT).includes('СТАТУС'));
console.log('✔ отчёт и статус\n');
console.log(rep);
console.log('\nВСЕ ПРОВЕРКИ ПРОЙДЕНЫ ✅');
