'use strict';
// Отправка сообщений в Telegram. Если токен не задан — просто печатает в консоль.

function stamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

async function send(text) {
  console.log(`[${stamp()}] ${text.replace(/\n/g, ' | ')}`);
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) console.error(`Telegram вернул ошибку ${res.status}. Проверьте токен и chat_id.`);
  } catch (e) {
    console.error('Telegram недоступен:', e.message);
  }
}

module.exports = { send };
