
const TelegramBot = require('../../classes/telegramBot');

const TOKEN = '123456:SECRET-TOKEN-VALUE';
const okResponse = (result) => ({ ok: true, status: 200, json: async () => ({ ok: true, result }) });
const errResponse = (status, body) => ({ ok: false, status, json: async () => body });
const waitFor = async (fn, ms = 1000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('waitFor: timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe('TelegramBot.call', () => {
  test('отправляет POST на метод Bot API и возвращает result', async () => {
    const fetchImpl = jest.fn(async () => okResponse({ id: 1 }));
    const bot = new TelegramBot({ token: TOKEN, fetchImpl });
    const result = await bot.sendMessage('42', 'привет', { disable_notification: true });
    expect(result).toEqual({ id: 1 });

    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(JSON.parse(opts.body)).toMatchObject({
      chat_id: '42', text: 'привет', parse_mode: 'HTML', disable_notification: true,
    });
  });

  test('sendVideo: Blob с диска уходит как есть, Buffer оборачивается; таймаут из параметра', async () => {
    jest.useFakeTimers();
    try {
      let aborted = null;
      const fetchImpl = jest.fn((url, opts) => new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => { aborted = Date.now(); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
      }));
      const bot = new TelegramBot({ token: TOKEN, fetchImpl });
      const blob = new Blob([Buffer.alloc(16)], { type: 'video/mp4' });
      const p = bot.sendVideo('42', blob, { caption: 'Двор', filename: 'cam01.mp4', timeoutMs: 300000 });
      p.catch(() => {});
      const form = fetchImpl.mock.calls[0][1].body;
      expect(form.get('video').size).toBe(16);
      expect(form.get('video').name).toBe('cam01.mp4');
      expect(form.get('timeoutMs')).toBeNull(); // не попадает в поля формы
      jest.advanceTimersByTime(299000);
      expect(aborted).toBeNull();
      jest.advanceTimersByTime(2000);
      await expect(p).rejects.toThrow();
    } finally {
      jest.useRealTimers();
    }
    const fetchImpl = jest.fn(async () => okResponse({ message_id: 5 }));
    const bot = new TelegramBot({ token: TOKEN, fetchImpl });
    await bot.sendVideo('42', Buffer.from('MP4DATA'));
    const video = fetchImpl.mock.calls[0][1].body.get('video');
    expect(video.size).toBe(7);
    expect(video.type).toBe('video/mp4');
  });

  test('sendPhoto: multipart/form-data без JSON-заголовка, файл JPEG и подпись', async () => {
    const fetchImpl = jest.fn(async () => okResponse({ message_id: 3 }));
    const bot = new TelegramBot({ token: TOKEN, fetchImpl });
    await bot.sendPhoto('42', Buffer.from('JPEG'), { caption: 'Ворота', disable_notification: true });

    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendPhoto`);
    expect(opts.headers).toBeUndefined();
    expect(opts.body).toBeInstanceOf(FormData);
    expect(opts.body.get('chat_id')).toBe('42');
    expect(opts.body.get('caption')).toBe('Ворота');
    expect(opts.body.get('parse_mode')).toBe('HTML');
    expect(opts.body.get('disable_notification')).toBe('true');
    const photo = opts.body.get('photo');
    expect(photo.type).toBe('image/jpeg');
    expect(Buffer.from(await photo.arrayBuffer()).toString()).toBe('JPEG');
  });

  test('setMyCommands: область и язык передаются только если заданы', async () => {
    const fetchImpl = jest.fn(async () => okResponse(true));
    const bot = new TelegramBot({ token: TOKEN, fetchImpl });
    await bot.setMyCommands([{ command: 'info', description: 'x' }]);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ commands: [{ command: 'info', description: 'x' }] });
    await bot.setMyCommands([], { scope: { type: 'all_private_chats' }, languageCode: 'ru' });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({ commands: [], scope: { type: 'all_private_chats' }, language_code: 'ru' });
  });

  test('обрезает текст до 4096 символов', async () => {
    const fetchImpl = jest.fn(async () => okResponse({}));
    const bot = new TelegramBot({ token: TOKEN, fetchImpl });
    await bot.sendMessage('1', 'x'.repeat(5000));
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).text).toHaveLength(4096);
  });

  test('ошибка API: код, retryAfter, без токена в тексте', async () => {
    const fetchImpl = jest.fn(async () => errResponse(429, {
      ok: false, error_code: 429, description: `Too Many Requests for ${TOKEN}`, parameters: { retry_after: 7 },
    }));
    const bot = new TelegramBot({ token: TOKEN, fetchImpl });
    const err = await bot.getMe().catch((e) => e);
    expect(err.name).toBe('TelegramApiError');
    expect(err.code).toBe(429);
    expect(err.retryAfter).toBe(7);
    expect(err.message).not.toContain('SECRET-TOKEN-VALUE');
  });

  test('сетевая ошибка не раскрывает токен', async () => {
    const fetchImpl = jest.fn(async (url) => { throw new Error(`connect failed ${url}`); });
    const bot = new TelegramBot({ token: TOKEN, fetchImpl });
    const err = await bot.getMe().catch((e) => e);
    expect(err.code).toBe('NETWORK');
    expect(err.message).not.toContain('SECRET-TOKEN-VALUE');
  });

  test('таймаут запроса даёт NETWORK', async () => {
    const fetchImpl = jest.fn((url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }));
    const bot = new TelegramBot({ token: TOKEN, fetchImpl, requestTimeoutMs: 20 });
    const err = await bot.getMe().catch((e) => e);
    expect(err.code).toBe('NETWORK');
  });

  test('требует token', () => {
    expect(() => new TelegramBot({ fetchImpl: () => {} })).toThrow('token');
  });
});

describe('TelegramBot polling', () => {
  test('обрабатывает обновления, сдвигает offset и корректно останавливается', async () => {
    let calls = 0;
    const bodies = [];
    const fetchImpl = jest.fn((url, opts) => {
      calls++;
      bodies.push(JSON.parse(opts.body));
      if (calls === 1) return Promise.resolve(okResponse([{ update_id: 5, message: {} }, { update_id: 6, message: {} }]));
      return new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    });
    const bot = new TelegramBot({ token: TOKEN, fetchImpl });
    const seen = [];

    bot.start(async (u) => { seen.push(u.update_id); }, { pollTimeoutS: 1 });
    await waitFor(() => calls >= 2);
    expect(seen).toEqual([5, 6]);
    expect(bodies[1].offset).toBe(7);

    await bot.stop();
    expect(bot.polling).toBe(false);
  });

  test('ошибка обработчика не останавливает polling', async () => {
    let calls = 0;
    const fetchImpl = jest.fn((url, opts) => {
      calls++;
      if (calls === 1) return Promise.resolve(okResponse([{ update_id: 1 }, { update_id: 2 }]));
      return new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    });
    const bot = new TelegramBot({ token: TOKEN, fetchImpl });
    const seen = [];
    bot.start(async (u) => { seen.push(u.update_id); if (u.update_id === 1) throw new Error('bad'); }, { pollTimeoutS: 1 });
    await waitFor(() => seen.length === 2);
    await bot.stop();
    expect(seen).toEqual([1, 2]);
  });

  test('после ошибки getUpdates повторяет запрос', async () => {
    let calls = 0;
    const fetchImpl = jest.fn((url, opts) => {
      calls++;
      if (calls === 1) return Promise.resolve(errResponse(500, { ok: false, error_code: 500, description: 'oops' }));
      return new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    });
    const bot = new TelegramBot({ token: TOKEN, fetchImpl });
    bot.start(async () => {}, { pollTimeoutS: 1, retryMinMs: 5, retryMaxMs: 10 });
    await waitFor(() => calls >= 2);
    await bot.stop();
  });
});

describe('TelegramBot: очередь по чатам и альбом', () => {
  const upd = (id, chat) => ({ update_id: id, message: { chat: { id: chat }, text: `m${id}` } });

  test('разные чаты — параллельно, один чат — строго по порядку', async () => {
    const bot = new TelegramBot({ token: TOKEN, fetchImpl: jest.fn() });
    const log = [];
    let releaseA;
    const gateA = new Promise((r) => { releaseA = r; });
    const onUpdate = async (u) => {
      log.push(`start ${u.message.text}`);
      if (u.update_id === 1) await gateA; // долгий ответ в чате A
      log.push(`end ${u.message.text}`);
    };
    bot.dispatch(upd(1, 'A'), onUpdate);
    bot.dispatch(upd(2, 'A'), onUpdate);
    const b = bot.dispatch(upd(3, 'B'), onUpdate);
    await b;
    expect(log).toEqual(['start m1', 'start m3', 'end m3']); // чат B не ждёт чат A, второе сообщение A ждёт первое
    releaseA();
    await bot.idle();
    expect(log).toEqual(['start m1', 'start m3', 'end m3', 'end m1', 'start m2', 'end m2']);
    expect(bot.queues.size).toBe(0);
  });

  test('ошибка обработчика не ломает очередь чата; нажатие кнопки — в очередь своего чата', async () => {
    const bot = new TelegramBot({ token: TOKEN, fetchImpl: jest.fn() });
    const seen = [];
    const onUpdate = async (u) => {
      seen.push(u.update_id);
      if (u.update_id === 1) throw new Error(`boom ${TOKEN}`);
    };
    bot.dispatch(upd(1, 'A'), onUpdate);
    await bot.dispatch({ update_id: 2, callback_query: { data: 'i:a', message: { chat: { id: 'A' } } } }, onUpdate);
    expect(seen).toEqual([1, 2]);
    expect(TelegramBot.chatOf({ update_id: 3 })).toBe('_');
  });

  test('sendMediaGroup: несколько кадров — multipart с attach://, один кадр — sendPhoto', async () => {
    const fetchImpl = jest.fn(async () => okResponse([]));
    const bot = new TelegramBot({ token: TOKEN, fetchImpl });
    await bot.sendMediaGroup('42', [{ jpeg: Buffer.from('a'), caption: 'Двор' }, { jpeg: Buffer.from('b') }]);
    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toMatch(/\/sendMediaGroup$/);
    expect(JSON.parse(opts.body.get('media'))).toEqual([
      { type: 'photo', media: 'attach://p0', caption: 'Двор', parse_mode: 'HTML' },
      { type: 'photo', media: 'attach://p1' },
    ]);
    expect(opts.body.get('p1')).toBeInstanceOf(Blob);
    await bot.sendMediaGroup('42', [{ jpeg: Buffer.from('a'), caption: 'Один' }]);
    expect(fetchImpl.mock.calls[1][0]).toMatch(/\/sendPhoto$/);
  });
});
