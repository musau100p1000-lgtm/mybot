'use strict';
// Отправка сообщений в Telegram. Если токен не задан — просто печатает в консоль.
// Длинные сообщения режутся на части (у Telegram лимит около 4000 символов).

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function split(text, max = 3800) {
  const out = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  out.push(rest);
  return out;
}

async function send(text) {
  console.log(`[${stamp()}] ${text.replace(/\n/g, ' | ')}`);
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chat = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chat) return;
  for (const part of split(text)) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: part }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        let detail = '';
        try { detail = (await res.json()).description || ''; } catch (e) { /* ignore */ }
        console.error(`Telegram вернул ошибку ${res.status}: ${detail} (длина токена: ${token.length}, длина chat_id: ${chat.length})`);
      }
    } catch (e) {
      console.error('Telegram недоступен:', e.message);
    }
  }
}

module.exports = { send, split };
