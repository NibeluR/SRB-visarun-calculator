// Telegram reminder bot for the Serbia Visarun Calculator.
//
// Flow:
//   1. The site links to https://t.me/<bot>?start=YYYYMMDD (the leave date).
//   2. The user presses Start, the bot receives "/start YYYYMMDD", saves
//      { chat id, leave date } and replies with a confirmation.
//   3. Once a minute a scheduler checks the date in REMINDER_TZ and, at or
//      after REMINDER_HOUR, sends the reminders that are due
//      (by default 3 days before, 1 day before and on the leave day).
//
// Uses long polling (getUpdates), so no webhook, public URL or extra
// dependency is needed - just the bot token. Data lives in
// DATA_DIR/telegram.json next to leaderboard.json (same persistent volume).
//
// Commands: /start [YYYYMMDD], /status, /stop.

const fs = require('fs');
const path = require('path');

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля',
  'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const WEEKDAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг',
  'пятница', 'суббота'];

// Leave dates further away than this are rejected as bogus (the calculator
// only ever produces dates up to ~30 days ahead).
const MAX_DAYS_AHEAD = 45;

function pluralDays(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} день`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} дня`;
  return `${n} дней`;
}

// "2026-12-15" -> "15 декабря 2026 (вторник)"
function formatRuDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${d} ${MONTHS[m - 1]} ${y} (${WEEKDAYS[weekday]})`;
}

// Date + hour in a given IANA time zone, e.g. { date: "2026-12-10", hour: 9 }
function zonedNow(now, timeZone) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hourCycle: 'h23'
  }).formatToParts(now)) {
    parts[p.type] = p.value;
  }
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

function daysBetween(fromIso, toIso) {
  const toUtc = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtc(toIso) - toUtc(fromIso)) / 86400000);
}

// "20261215" -> "2026-12-15", or null if it isn't a real calendar date.
function parseStartParam(param) {
  if (!/^\d{8}$/.test(param || '')) return null;
  const y = Number(param.slice(0, 4));
  const m = Number(param.slice(4, 6));
  const d = Number(param.slice(6, 8));
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${param.slice(0, 4)}-${param.slice(4, 6)}-${param.slice(6, 8)}`;
}

function createTelegramBot(options) {
  const {
    token,
    dataDir,
    apiBase = 'https://api.telegram.org',
    timeZone = 'Europe/Belgrade',
    reminderHour = 9,
    reminderDays = [3, 1, 0],
    siteUrl = 'https://srb-visa-calculator.pages.dev/',
    now = () => new Date(),
    pollTimeoutSec = 50,
    log = console
  } = options;

  const dataFile = path.join(dataDir, 'telegram.json');
  const days = [...new Set(reminderDays)].sort((a, b) => b - a);
  let state = { offset: 0, subscriptions: {} };
  let stopped = false;
  let tickTimer = null;

  // --- storage -----------------------------------------------------------
  try {
    if (fs.existsSync(dataFile)) {
      const parsed = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      state = {
        offset: Number(parsed.offset) || 0,
        subscriptions: parsed.subscriptions && typeof parsed.subscriptions === 'object' ? parsed.subscriptions : {}
      };
    }
  } catch (err) {
    log.error('Telegram: failed to read telegram.json, starting empty:', err.message);
  }

  let writeChain = Promise.resolve();
  function save() {
    const snapshot = JSON.stringify(state, null, 2);
    writeChain = writeChain
      .then(() => fs.promises.mkdir(dataDir, { recursive: true }))
      .then(() => fs.promises.writeFile(dataFile, snapshot, 'utf8'))
      .catch((err) => log.error('Telegram: failed to save telegram.json:', err.message));
    return writeChain;
  }

  // --- Telegram API ------------------------------------------------------
  async function api(method, body, signal) {
    const res = await fetch(`${apiBase}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) {
      const err = new Error(`${method} failed: ${data.error_code || res.status} ${data.description || ''}`.trim());
      err.code = data.error_code || res.status;
      throw err;
    }
    return data.result;
  }

  async function send(chatId, text) {
    try {
      await api('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true });
      return true;
    } catch (err) {
      // 403: the user blocked the bot / deleted the chat - nothing more to send.
      if (err.code === 403 && state.subscriptions[chatId]) {
        delete state.subscriptions[chatId];
        save();
        log.log(`Telegram: chat ${chatId} blocked the bot, subscription removed.`);
      } else {
        log.error(`Telegram: sendMessage to ${chatId} failed:`, err.message);
      }
      return false;
    }
  }

  function scheduleText() {
    const parts = days.map((d) => (d === 0 ? 'в день выезда' : `за ${pluralDays(d)}`));
    const hh = String(reminderHour).padStart(2, '0');
    return `Напомню ${parts.join(', ')} в ${hh}:00 (время Сербии).`;
  }

  // --- commands ----------------------------------------------------------
  async function handleMessage(msg) {
    if (!msg || !msg.chat || typeof msg.text !== 'string') return;
    if (msg.chat.type !== 'private') return;
    const chatId = String(msg.chat.id);
    const [command, param] = msg.text.trim().split(/\s+/);
    const cmd = command.toLowerCase().replace(/@.*$/, '');

    if (cmd === '/start' && param) {
      const leaveDate = parseStartParam(param);
      const today = zonedNow(now(), timeZone).date;
      if (!leaveDate) {
        await send(chatId, `Не удалось распознать дату. Откройте калькулятор и нажмите колокольчик ещё раз:\n${siteUrl}`);
        return;
      }
      const left = daysBetween(today, leaveDate);
      if (left < 0) {
        await send(chatId, `Дата выезда ${formatRuDate(leaveDate)} уже прошла. Рассчитайте новую дату:\n${siteUrl}`);
        return;
      }
      if (left > MAX_DAYS_AHEAD) {
        await send(chatId, `Эта дата слишком далеко. Рассчитайте дату на сайте:\n${siteUrl}`);
        return;
      }
      // Reminders for "now or already past" are covered by this confirmation.
      const sent = days.filter((d) => d >= left);
      state.subscriptions[chatId] = { leaveDate, sent, createdAt: now().toISOString() };
      await save();

      const leftText = left === 0 ? 'Выезд сегодня!' : `Осталось: ${pluralDays(left)}.`;
      const upcoming = days.some((d) => d < left);
      await send(chatId,
        `✅ Готово! Дата выезда из Сербии: ${formatRuDate(leaveDate)}.\n${leftText}\n\n` +
        (upcoming ? `${scheduleText()}\n` : '') +
        'Новая дата заменит старую. /status — текущая дата, /stop — отключить напоминания.');
      return;
    }

    if (cmd === '/start') {
      await send(chatId,
        `Привет! Я напоминаю о дате выезда из Сербии.\n\nОткройте калькулятор, укажите дату въезда, ` +
        `нажмите колокольчик 🔔 и выберите Telegram:\n${siteUrl}`);
      return;
    }

    if (cmd === '/status') {
      const sub = state.subscriptions[chatId];
      if (!sub) {
        await send(chatId, `Напоминаний нет. Настроить можно на сайте:\n${siteUrl}`);
      } else {
        const left = daysBetween(zonedNow(now(), timeZone).date, sub.leaveDate);
        await send(chatId, `Дата выезда: ${formatRuDate(sub.leaveDate)}. ` +
          (left <= 0 ? 'Выезд сегодня!' : `Осталось: ${pluralDays(left)}.`));
      }
      return;
    }

    if (cmd === '/stop') {
      if (state.subscriptions[chatId]) {
        delete state.subscriptions[chatId];
        await save();
      }
      await send(chatId, 'Напоминания отключены. Чтобы включить снова, нажмите колокольчик на сайте.');
      return;
    }

    await send(chatId, 'Команды: /status — дата выезда, /stop — отключить напоминания.');
  }

  // --- scheduler ---------------------------------------------------------
  let ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const { date: today, hour } = zonedNow(now(), timeZone);
      let changed = false;
      for (const [chatId, sub] of Object.entries(state.subscriptions)) {
        const left = daysBetween(today, sub.leaveDate);
        if (left < 0) {
          delete state.subscriptions[chatId];
          changed = true;
          continue;
        }
        for (const d of days) {
          if (sub.sent.includes(d)) continue;
          if (left < d) {
            // Missed (e.g. server was down that day) - don't send a wrong
            // "3 days left" a day late, just skip it.
            sub.sent.push(d);
            changed = true;
          } else if (left === d && hour >= reminderHour) {
            const text = d === 0
              ? `🛂 Сегодня, ${formatRuDate(sub.leaveDate)}, последний день — нужно выехать из Сербии.`
              : `⏰ Напоминание: через ${pluralDays(d)}, ${formatRuDate(sub.leaveDate)}, нужно выехать из Сербии.`;
            sub.sent.push(d);
            changed = true;
            await send(chatId, text);
          }
        }
        // Everything sent - keep it until the leave date passes so /status works.
      }
      if (changed) await save();
    } catch (err) {
      log.error('Telegram: scheduler error:', err.message);
    } finally {
      ticking = false;
    }
  }

  // --- polling loop ------------------------------------------------------
  let abort = null;
  async function pollLoop() {
    let backoff = 1000;
    while (!stopped) {
      try {
        abort = new AbortController();
        const updates = await api('getUpdates', {
          offset: state.offset,
          timeout: pollTimeoutSec,
          allowed_updates: ['message']
        }, abort.signal);
        backoff = 1000;
        for (const update of updates) {
          state.offset = update.update_id + 1;
          try {
            await handleMessage(update.message);
          } catch (err) {
            log.error('Telegram: failed to handle update:', err.message);
          }
        }
        if (updates.length) await save();
      } catch (err) {
        if (stopped) break;
        // 409 = another instance is polling (normal for a few seconds during
        // a Coolify redeploy while the old container is still running).
        log.error('Telegram: getUpdates error:', err.message);
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 30000);
      }
    }
  }

  return {
    async start() {
      try {
        const me = await api('getMe');
        log.log(`Telegram bot @${me.username} started (reminders at ${reminderHour}:00 ${timeZone}, days: ${days.join(',')}).`);
        // getUpdates doesn't work while a webhook is set.
        await api('deleteWebhook', { drop_pending_updates: false });
      } catch (err) {
        log.error('Telegram: startup check failed (is TELEGRAM_BOT_TOKEN correct?):', err.message);
      }
      pollLoop();
      tick();
      tickTimer = setInterval(tick, 60 * 1000);
    },
    stop() {
      stopped = true;
      if (abort) abort.abort();
      if (tickTimer) clearInterval(tickTimer);
    },
    // exposed for tests / health
    tick,
    handleMessage,
    getState: () => state,
    subscriberCount: () => Object.keys(state.subscriptions).length
  };
}

module.exports = { createTelegramBot, parseStartParam, formatRuDate, daysBetween, zonedNow, pluralDays };
