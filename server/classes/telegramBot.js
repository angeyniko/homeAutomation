// classes/telegramBot.js
// Тонкий клиент Telegram Bot API без внешних зависимостей (нужен Node.js 18+).
// Отправка сообщений и приём обновлений через long polling (getUpdates).
// Обновления разных чатов обрабатываются параллельно, одного чата — строго по порядку: долгий ответ
// одному пользователю (много сообщений, медленный канал) не задерживает остальных.
// Токен никогда не попадает в логи и тексты ошибок.
'use strict';

const logger = require('../services/logger.js');
logger.initLogging();

class TelegramApiError extends Error {
  constructor(message, { code = null, status = null, retryAfter = null } = {}) {
    super(message);
    this.name = 'TelegramApiError';
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

class TelegramBot {
  constructor({
    token,
    apiBase = 'https://api.telegram.org',
    fetchImpl = globalThis.fetch,
    requestTimeoutMs = 15000,
  } = {}) {
    if (!token) throw new Error('TelegramBot: не задан token');
    if (typeof fetchImpl !== 'function') throw new Error('TelegramBot: fetch недоступен (нужен Node.js 18+)');
    this.token = token;
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
    this.requestTimeoutMs = requestTimeoutMs;
    this.polling = false;
    this.abort = null;
    this.offset = 0;
    this.loopPromise = null;
    this.queues = new Map();   // chatId → хвост очереди обработки (Promise)
  }

  // Чат обновления: сообщение или нажатие кнопки; прочее — общая очередь
  static chatOf(update) {
    const chat = update?.message?.chat || update?.callback_query?.message?.chat || update?.edited_message?.chat;
    return chat?.id !== undefined ? String(chat.id) : '_';
  }

  // Ставит обновление в очередь его чата. Возвращает промис обработки (для тестов и stop)
  dispatch(update, onUpdate) {
    const key = TelegramBot.chatOf(update);
    const prev = this.queues.get(key) || Promise.resolve();
    const next = prev
      .then(() => onUpdate(update))
      .catch((e) => logger.logErrorMessage(`[TelegramBot] - onUpdate: ${this.sanitize(e.message)}`))
      .finally(() => { if (this.queues.get(key) === next) this.queues.delete(key); });
    this.queues.set(key, next);
    return next;
  }

  // Дождаться обработки всех принятых обновлений (не дольше timeoutMs)
  idle(timeoutMs = 5000) {
    const all = Promise.all([...this.queues.values()]);
    return Promise.race([all, new Promise((r) => { const t = setTimeout(r, timeoutMs); t.unref?.(); })]);
  }

  sanitize(text) {
    return String(text).split(this.token).join('***');
  }

  async call(method, params = {}, { timeoutMs = this.requestTimeoutMs, signal } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      // FormData (файлы) — multipart с заголовком от fetch, остальное — JSON
      const multipart = typeof FormData !== 'undefined' && params instanceof FormData;
      const res = await this.fetchImpl(`${this.apiBase}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: multipart ? undefined : { 'Content-Type': 'application/json' },
        body: multipart ? params : JSON.stringify(params),
        signal: controller.signal,
      });

      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }

      if (!res.ok || !body || body.ok !== true) {
        throw new TelegramApiError(this.sanitize(body?.description || `HTTP ${res.status}`), {
          code: body?.error_code ?? res.status,
          status: res.status,
          retryAfter: body?.parameters?.retry_after ?? null,
        });
      }
      return body.result;
    } catch (e) {
      if (e instanceof TelegramApiError) throw e;
      const text = e.name === 'AbortError' ? 'timeout или отмена запроса' : e.message;
      throw new TelegramApiError(this.sanitize(text), { code: 'NETWORK' });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  getMe() {
    return this.call('getMe');
  }

  sendMessage(chatId, text, extra = {}) {
    return this.call('sendMessage', {
      chat_id: chatId,
      text: String(text).slice(0, 4096),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    });
  }

  // Фото из памяти (Buffer JPEG): Bot API принимает файл только в multipart/form-data
  sendPhoto(chatId, jpeg, { caption = '', filename = 'photo.jpg', mime = 'image/jpeg', ...extra } = {}) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (caption) {
      form.append('caption', String(caption).slice(0, 1024));
      form.append('parse_mode', 'HTML');
    }
    for (const [k, v] of Object.entries(extra)) form.append(k, String(v));
    form.append('photo', new Blob([jpeg], { type: mime }), filename);
    return this.call('sendPhoto', form);
  }

  // Альбом фото (2–10 кадров одним сообщением): photos = [{ jpeg, caption }]. Подпись — у каждого кадра.
  // Один кадр — обычный sendPhoto (альбом из одного Telegram не принимает).
  sendMediaGroup(chatId, photos, { disableNotification = false } = {}) {
    const list = photos.slice(0, 10);
    if (list.length === 1) {
      return this.sendPhoto(chatId, list[0].jpeg, { caption: list[0].caption || '', ...(disableNotification ? { disable_notification: true } : {}) });
    }
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (disableNotification) form.append('disable_notification', 'true');
    form.append('media', JSON.stringify(list.map((p, i) => ({
      type: 'photo', media: `attach://p${i}`, ...(p.caption ? { caption: String(p.caption).slice(0, 1024), parse_mode: 'HTML' } : {}),
    }))));
    list.forEach((p, i) => form.append(`p${i}`, new Blob([p.jpeg], { type: 'image/jpeg' }), `p${i}.jpg`));
    return this.call('sendMediaGroup', form);
  }

  // Видео MP4: Buffer или Blob. Blob из fs.openAsBlob читается с диска при отправке — файл не грузится
  // в память целиком. Воспроизведение в чате требует H.264. timeoutMs — предел на загрузку
  // (большой клип по медленному каналу грузится долго; по умолчанию 120 с).
  sendVideo(chatId, video, { caption = '', filename = 'clip.mp4', timeoutMs = 120000, ...extra } = {}) {
    const size = video.size ?? video.length;
    logger.logVideoMessage(`[TelegramBot] - sendVideo: чат ${chatId}, ${filename}, ${size} байт, таймаут ${Math.round(timeoutMs / 1000)} с`);
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (caption) {
      form.append('caption', String(caption).slice(0, 1024));
      form.append('parse_mode', 'HTML');
    }
    form.append('supports_streaming', 'true');
    for (const [k, v] of Object.entries(extra)) form.append(k, String(v));
    form.append('video', video instanceof Blob ? video : new Blob([video], { type: 'video/mp4' }), filename);
    return this.call('sendVideo', form, { timeoutMs });
  }

  // Ответ на нажатие кнопки (убирает «часики» у кнопки; text — всплывающая подсказка)
  answerCallbackQuery(callbackQueryId, text = '') {
    return this.call('answerCallbackQuery', { callback_query_id: callbackQueryId, ...(text ? { text: String(text).slice(0, 200) } : {}) });
  }

  // Правка сообщения бота (меню /set: значение меняется кнопками в том же сообщении)
  editMessageText(chatId, messageId, text, extra = {}) {
    return this.call('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: String(text).slice(0, 4096),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    });
  }

  // Бот может удалять входящие сообщения в личном чате (сообщение с паролем)
  deleteMessage(chatId, messageId) {
    return this.call('deleteMessage', { chat_id: chatId, message_id: messageId });
  }

  // Меню команд («/» в поле ввода). scope — { type: 'default' | 'all_private_chats' | … },
  // languageCode — 'ru', 'en'…; без них — общий список. Telegram показывает самый точный из заданных.
  setMyCommands(commands, { scope, languageCode } = {}) {
    return this.call('setMyCommands', {
      commands,
      ...(scope ? { scope } : {}),
      ...(languageCode ? { language_code: languageCode } : {}),
    });
  }

  getMyCommands({ scope, languageCode } = {}) {
    return this.call('getMyCommands', {
      ...(scope ? { scope } : {}),
      ...(languageCode ? { language_code: languageCode } : {}),
    });
  }

  getUpdates({ offset, timeout = 25, signal } = {}) {
    return this.call(
      'getUpdates',
      // callback_query — нажатия inline-кнопок (команды бота)
      { offset, timeout, allowed_updates: ['message', 'callback_query'] },
      { timeoutMs: (timeout + 10) * 1000, signal }
    );
  }

  sleep(ms, signal) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', done);
        resolve();
      }
      if (signal) signal.addEventListener('abort', done, { once: true });
    });
  }

  start(onUpdate, { pollTimeoutS = 25, retryMinMs = 1000, retryMaxMs = 30000 } = {}) {
    if (this.polling) return;
    this.polling = true;
    this.abort = new AbortController();
    this.loopPromise = this.loop(onUpdate, { pollTimeoutS, retryMinMs, retryMaxMs });
  }

  async loop(onUpdate, { pollTimeoutS, retryMinMs, retryMaxMs }) {
    let delay = retryMinMs;
    while (this.polling) {
      try {
        const updates = await this.getUpdates({
          offset: this.offset || undefined,
          timeout: pollTimeoutS,
          signal: this.abort.signal,
        });
        delay = retryMinMs;
        for (const update of updates) {
          this.offset = update.update_id + 1;
          this.dispatch(update, onUpdate); // не ждём: следующий getUpdates сразу, чаты — параллельно
        }
        // Много чатов с долгими ответами — не копим очереди без предела
        if (this.queues.size > 50) await this.idle(30000);
      } catch (e) {
        if (!this.polling) break;
        logger.logErrorMessage(`[TelegramBot] - getUpdates: ${e.message}`);
        const wait = e.retryAfter ? e.retryAfter * 1000 : (e.code === 409 ? retryMaxMs : delay);
        await this.sleep(wait, this.abort.signal);
        delay = Math.min(delay * 2, retryMaxMs);
      }
    }
  }

  async stop() {
    if (!this.polling) return;
    this.polling = false;
    if (this.abort) this.abort.abort();
    if (this.loopPromise) await this.loopPromise;
    this.loopPromise = null;
    await this.idle(5000);
  }
}

module.exports = TelegramBot;
module.exports.TelegramApiError = TelegramApiError;
