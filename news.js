'use strict';
// НОВОСТНОЙ ФИЛЬТР (идея из навыка trader-news, переделана под крипту).
// Читает открытые RSS-ленты крипто-СМИ, ищет тревожные новости (взлом, банкротство,
// запрет, иск и т.п.) и ставит «тормоз» на новые покупки по затронутым монетам.
// Бот НЕ торгует на основе новостей и не «понимает» их смысл: это только защита.

// Названия монет для поиска в заголовках. Для остальных ищем сам тикер (если он не похож на обычное слово).
const NAMES = {
  XBT: 'bitcoin|btc', ETH: 'ethereum|ether|eth', SOL: 'solana|sol', XRP: 'xrp|ripple', ADA: 'cardano|ada',
  DOGE: 'dogecoin|doge', DOT: 'polkadot', LINK: 'chainlink', AVAX: 'avalanche|avax', LTC: 'litecoin',
  BCH: 'bitcoin cash', ATOM: 'cosmos', XLM: 'stellar', TRX: 'tron', POL: 'polygon', MATIC: 'polygon',
  UNI: 'uniswap', AAVE: 'aave', NEAR: 'near protocol', SUI: 'sui', TON: 'toncoin', SHIB: 'shiba inu|shib',
};
const AMBIGUOUS = new Set(['ONE', 'OP', 'GAS', 'FIL', 'APE', 'ARB', 'S', 'SAND', 'MINA', 'FLOW', 'AUDIO', 'ENS']);
const reCache = new Map();
function baseOf(pair) {
  const b = pair.replace(/USD$/, '');
  return b === 'XDG' ? 'DOGE' : b;
}
function coinRe(pair) {
  if (reCache.has(pair)) return reCache.get(pair);
  const base = baseOf(pair);
  let re = null;
  const key = base === 'BTC' ? 'XBT' : base;
  if (NAMES[key]) re = new RegExp('\\b(' + NAMES[key] + ')\\b', 'i');
  else if (base.length >= 3 && !AMBIGUOUS.has(base)) re = new RegExp('\\b' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');
  reCache.set(pair, re);
  return re;
}
const MARKET_RE = /\b(crypto|cryptocurrency|cryptocurrencies|stablecoin|stablecoins|defi|tether|usdt|usdc|binance|coinbase|kraken|exchange)\b/i;

const DEFAULT_DANGER = ['hack', 'hacked', 'hackers', 'exploit', 'exploited', 'stolen', 'theft', 'drained', 'bankrupt', 'bankruptcy',
  'insolvent', 'insolvency', 'halts withdrawals', 'halted withdrawals', 'suspends withdrawals', 'delist', 'delists', 'delisting',
  'ban', 'bans', 'banned', 'crackdown', 'lawsuit', 'sues', 'sued', 'charges', 'charged', 'indictment', 'fraud', 'ponzi',
  'rug pull', 'depeg', 'depegs', 'collapse', 'collapses', 'crash', 'crashes', 'plunge', 'plunges', 'plummets', 'outage', 'shutdown'];
// Если в заголовке есть тревожное слово, но и слово о возврате или раскрытии, это не повод для тормоза
// («полиция вернула украденное», «хакер арестован»).
const MITIGATING = ['recover', 'recovers', 'recovered', 'recovery', 'seized', 'seizes', 'arrest', 'arrests', 'arrested', 'returned',
  'returns', 'refund', 'refunds', 'refunded', 'reimburse', 'reimburses', 'reimbursed', 'repaid', 'restored', 'patched', 'fixed',
  'foiled', 'thwarted', 'dismissed', 'dropped', 'acquitted', 'cleared'];
const POSITIVE = ['approval', 'approved', 'etf', 'adoption', 'partnership', 'upgrade', 'record high', 'all-time high', 'rally', 'surge', 'inflows'];

const wordRe = (words) => new RegExp('\\b(' + words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b', 'i');

function coinName(pair) {
  const b = baseOf(pair);
  return b === 'XBT' ? 'BTC' : b;
}

function decode(s) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/<[^>]+>/g, '').trim();
}
function tag(block, name) {
  const m = block.match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>', 'i'));
  return m ? decode(m[1]) : '';
}

// Разбор RSS или Atom без внешних библиотек.
function parseFeed(xml) {
  const items = [];
  const re = /<(item|entry)[\s>][\s\S]*?<\/\1>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const b = m[0];
    const title = tag(b, 'title');
    let link = tag(b, 'link');
    if (!link) {
      const h = b.match(/<link[^>]*href="([^"]+)"/i);
      link = h ? h[1] : '';
    }
    const d = tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated');
    const date = Date.parse(d);
    items.push({ title, link, date: Number.isNaN(date) ? null : date });
  }
  return items;
}

// Чистая функция: анализирует новости, ничего не скачивает (поэтому её легко проверить тестом).
function analyzeItems(items, cfg, now, pairsOverride) {
  const N = cfg.news;
  const pairs = pairsOverride || cfg.trading.pairs;
  const dangerRe = wordRe(N.danger_words && N.danger_words.length ? N.danger_words : DEFAULT_DANGER);
  const posRe = wordRe(POSITIVE);
  const mitRe = wordRe(MITIGATING);
  const blockMs = N.block_hours * 3600 * 1000;
  const blocks = {};
  const score = {};
  const dangerItems = [];
  for (const p of pairs) score[p] = 0;
  for (const it of items) {
    if (!it.date || !it.title || now - it.date > 24 * 3600 * 1000) continue;
    const mentioned = pairs.filter((p) => { const re = coinRe(p); return re && re.test(it.title); });
    const affected = mentioned.length ? mentioned : (MARKET_RE.test(it.title) ? pairs : []);
    if (!affected.length) continue;
    const danger = dangerRe.test(it.title) && !mitRe.test(it.title);
    if (danger) {
      for (const p of affected) score[p] -= 1;
      if (now - it.date <= blockMs) {
        for (const p of affected) blocks[p] = Math.max(blocks[p] || 0, it.date + blockMs);
        dangerItems.push({ title: it.title, link: it.link, pairs: affected });
      }
    } else if (posRe.test(it.title)) {
      for (const p of affected) score[p] += 1;
    }
  }
  return { blocks, score, dangerItems };
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (paper-trader)' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}

async function check(cfg, state, now, pairs) {
  const N = cfg.news;
  state.news_seen = state.news_seen || [];
  const items = [];
  let okFeeds = 0;
  await Promise.all((N.feeds || []).map(async (url) => {
    try {
      items.push(...parseFeed(await fetchText(url)));
      okFeeds++;
    } catch (e) {
      console.error(`Лента недоступна (${url}): ${e.message}`);
    }
  }));
  let fng = null;
  if (N.fear_greed) {
    try {
      const j = JSON.parse(await fetchText('https://api.alternative.me/fng/?limit=1'));
      fng = Number(j.data[0].value);
    } catch (e) { /* индекс страха необязателен */ }
  }
  if (okFeeds === 0) return { blocks: state.blocks || {}, score: {}, fng, notices: [], ok: false };

  const a = analyzeItems(items, cfg, now, pairs);
  const notices = [];
  for (const d of a.dangerItems) {
    const key = d.link || d.title;
    if (state.news_seen.includes(key) || notices.length >= 3) continue;
    state.news_seen.push(key);
    notices.push(`⚠️ Тревожная новость: ${d.title}\n${d.link}\nНовые покупки по ${d.pairs.map(coinName).join(', ')} приостановлены на ${N.block_hours} ч.`);
  }
  state.news_seen = state.news_seen.slice(-500);
  return { blocks: a.blocks, score: a.score, fng, notices, ok: true };
}

module.exports = { check, analyzeItems, parseFeed, coinName };
