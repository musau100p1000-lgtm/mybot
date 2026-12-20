'use strict';
// САМОПРОВЕРКА. Запускается командой: node selftest.js
// Гоняет бота по случайным выдуманными ценами (интернет не нужен)
// и проверяет, что код не ломается. Прибыль в этом тесте НИЧЕГО не значит.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ema, rsi } = require('./indicators');
const bot = require('./bot');
const learning = require('./learning');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));

// 1. Индикаторы
const up = Array.from({ length: 50 }, (_, i) => 100 + i);
assert.strictEqual(Math.round(rsi(up, 14)[49]), 100, 'RSI на сплошном росте должен быть 100');
const e = ema(up, 10);
assert(e[9] !== null && e[8] === null, 'EMA считается с нужного места');
console.log('✔ индикаторы работают');

// 2. Симуляция на выдуманных ценах
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(12345);
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

const closes = [];
let price = 30000;
for (let i = 0; i < 8000; i++) {
  price *= 1 + 0.00005 + 0.004 * gauss();
  closes.push(price);
}

const state = bot.newState(cfg);
const t0 = Date.UTC(2026, 0, 1);
for (let i = 150; i < closes.length; i++) {
  bot.step(state, cfg, closes.slice(0, i + 1), closes[i], t0 + i * 15 * 60000, i);
  assert(state.cash >= -1e-9, 'денег на счёте не может быть меньше нуля');
  assert(Number.isFinite(bot.equity(state, closes[i])), 'капитал должен быть числом');
}
const n = state.trades.length;
assert(n > 0, 'за 8000 свечей должна быть хотя бы одна сделка');
const wins = state.trades.filter((t) => t.profit_usd > 0).length;
console.log(`✔ симуляция прошла: сделок ${n}, выигрышных ${wins}, капитал ${bot.equity(state, closes[closes.length - 1]).toFixed(2)} (старт ${cfg.trading.start_capital})`);

// 3. Модуль обучения
const few = learning.analyze(state.trades.slice(0, 3), cfg, 30);
assert.strictEqual(few.ready, false);
const rep = learning.analyze(state.trades, cfg, 30);
assert(typeof rep.text === 'string' && rep.text.length > 10);
console.log('✔ модуль обучения работает\n');
console.log(rep.text);
console.log('\nВСЕ ПРОВЕРКИ ПРОЙДЕНЫ ✅');
