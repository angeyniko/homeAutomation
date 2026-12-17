// Цепочка «событие камеры → ffmpeg → клип → Telegram → хранилище» и строки [VIDEO] (LOG_LEVEL=dev_video).
// ffmpeg подменён: «процесс» пишет файл заданного размера и завершается с заданным кодом.
'use strict';

const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const logger = require('../../services/logger');
const {
  createMotionClipService, createCameraEventsRouter, parseCameraEvent, parseFfmpegMajor, uploadTimeoutMs,
} = require('../../services/motionClipService');

const CAMERA = { id: 'cam01', title: 'Двор', dID: 'igumen', minLevel: 1, source: 'rtsp://u:secret@10.0.0.5/s' };

function fakeSpawn({ bytes = 2048, code = 0, delay = 5 } = {}) {
  const calls = [];
  const spawn = (bin, args) => {
    calls.push({ bin, args });
    const child = new EventEmitter();
    child.pid = 4242;
    child.stderr = new EventEmitter();
    child.kill = jest.fn((signal) => setImmediate(() => child.emit('close', null, signal)));
    setTimeout(() => {
      fs.writeFileSync(args[args.length - 1], Buffer.alloc(bytes, 1));
      if (code) child.stderr.emit('data', 'rtsp://u:secret@10.0.0.5/s: Connection refused');
      child.emit('close', code, null);
    }, delay);
    return child;
  };
  return { spawn, calls };
}

function setup({
  spawnOpts, users = [{ username: 'anna', telegram: { chatId: 1 } }], telegram, keep = true, cooldownSec = 60,
  major = 4, frame = null, extra = '',
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-'));
  const { spawn, calls } = fakeSpawn(spawnOpts);
  const tg = telegram === undefined ? {
    sendVideoToUsers: jest.fn(async (u) => u.length),
    sendToUsers: jest.fn(async (u) => u.length),
    sendPhotosToUsers: jest.fn(async (u) => u.length),
  } : telegram;
  const opened = [];
  const service = createMotionClipService({
    spawn,
    loadVideo: () => ({ ffmpegPath: 'ffmpeg', ffmpegExtraArgs: extra }),
    ffmpegVersion: jest.fn(async () => major),
    getFrame: () => frame,
    openFile: async (file) => {
      opened.push(file);
      return fs.openAsBlob(file, { type: 'video/mp4' });
    },
    loadCameraList: () => ({ cameras: [CAMERA] }),
    getTelegram: () => tg,
    getUsers: async () => users,
  });
  service.init({
    token: 'tok', eventTypes: ['vmd'], tamperTypes: ['shelteralarm'], tamperCooldownSec: 300,
    seconds: 3, cooldownSec, maxParallel: 2, transcode: false,
    tmpDir: path.join(dir, 'tmp'), keepDir: keep ? path.join(dir, 'keep') : '',
    keepDays: 7, keepMaxMb: 0, keepSweepMin: 60, maxMb: 49, rtspTimeoutSec: 10, uploadMinKbit: 500,
  });
  return { service, calls, tg, dir, opened };
}

describe('motionClipService', () => {
  const saved = process.env.LOG_LEVEL;
  let out;

  beforeEach(() => {
    out = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    process.env.LOG_LEVEL = saved;
    logger.initLogging();
    jest.restoreAllMocks();
  });

  const videoLines = () => out.mock.calls.map((c) => c[0]).filter((l) => l.startsWith('[VIDEO]'));

  test('движение: запись, сохранение, отправка из файла хранилища; tmp очищается', async () => {
    const { service, calls, tg, dir, opened } = setup();
    expect(await service.handleEvent('cam01', { type: 'VMD', state: 'active' })).toBe('started');
    await service.whenIdle();
    expect(calls).toHaveLength(1);
    expect(tg.sendVideoToUsers).toHaveBeenCalledTimes(1);
    const [, video, opts] = tg.sendVideoToUsers.mock.calls[0];
    expect(video).toBeInstanceOf(Blob); // файл с диска, не Buffer в памяти
    expect(video.size).toBe(2048);
    expect(opts.filename).toBe('cam01.mp4');
    expect(opts.tag).toMatch(/cam01#1$/);
    expect(opts.timeoutMs).toBe(uploadTimeoutMs(2048, 500));
    expect(opened[0]).toContain(path.join(dir, 'keep', 'cam01'));
    expect(fs.readdirSync(path.join(dir, 'tmp'))).toEqual([]);
    const days = fs.readdirSync(path.join(dir, 'keep', 'cam01'));
    expect(fs.readdirSync(path.join(dir, 'keep', 'cam01', days[0]))).toHaveLength(1);
    expect(service.getStats()).toMatchObject({ started: 1, clipsSent: 1, clipsFailed: 0, clipsKept: 1 });
  });

  test('dev_video: строки по всем этапам с номером события, пароль камеры скрыт', async () => {
    process.env.LOG_LEVEL = 'dev_video';
    logger.initLogging();
    const { service } = setup();
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    const lines = videoLines();
    const text = lines.join('\n');
    expect(lines.every((l) => l.includes('cam01#1'))).toBe(true);
    for (const stage of ['событие VMD / active', 'решение: started', 'запрос видео: ffmpeg', 'ffmpeg запущен, pid 4242',
      'видео получено: 0.00 МБ', 'сохранено на диск:', 'получатели: anna', 'Telegram: отправка', 'Telegram: доставлено 1 из 1',
      'итог: чатов 1']) {
      expect(text).toContain(stage);
    }
    expect(text).not.toContain('secret');
    // Отладка других служб (logDevMessage) на этом уровне не пишется
    logger.logDevMessage('чужое');
    expect(out.mock.calls.some((c) => String(c[0]).includes('чужое'))).toBe(false);
  });

  test('без dev_video строк [VIDEO] нет', async () => {
    process.env.LOG_LEVEL = 'info';
    logger.initLogging();
    const { service } = setup();
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    expect(videoLines()).toEqual([]);
  });

  test('пропущенные события объясняются в логе', async () => {
    process.env.LOG_LEVEL = 'dev_video';
    logger.initLogging();
    const { service } = setup();
    expect(await service.handleEvent('cam01', { type: 'VMD', state: 'inactive' })).toBe('inactive');
    expect(await service.handleEvent('cam01', { type: 'io', state: 'active' })).toBe('ignored');
    expect(await service.handleEvent('camX', { type: 'VMD', state: 'active' })).toBe('unknown-camera');
    expect(await service.handleEvent('cam01', { type: 'VMD', state: 'active' })).toBe('started');
    expect(await service.handleEvent('cam01', { type: 'VMD', state: 'active' })).toBe('cooldown');
    await service.whenIdle();
    expect(await service.handleEvent('cam01', { type: 'VMD', state: 'active' })).toBe('cooldown');
    const text = videoLines().join('\n');
    expect(text).toMatch(/#1: решение: inactive — конец события/);
    expect(text).toMatch(/#2: решение: ignored — тип не входит/);
    expect(text).toMatch(/camX#3: решение: unknown-camera/);
    expect(text).toMatch(/#6: пауза камеры: осталось \d+ с/);
  });

  test('ffmpeg с ошибкой: клип не сохраняется, в логе код и причина без пароля', async () => {
    process.env.LOG_LEVEL = 'dev_video';
    logger.initLogging();
    const { service, tg, dir } = setup({ spawnOpts: { code: 1 } });
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    expect(tg.sendVideoToUsers).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, 'keep', 'cam01'))).toBe(false);
    expect(fs.readdirSync(path.join(dir, 'tmp'))).toEqual([]);
    const text = videoLines().join('\n');
    expect(text).toContain('ffmpeg завершился с ошибкой code=1');
    expect(text).toContain('итог: ошибка');
    // Движение было — подписчик узнаёт о нём и без видео
    expect(tg.sendToUsers).toHaveBeenCalledTimes(1);
    expect(tg.sendToUsers.mock.calls[0][1].payload).toMatchObject({ title: 'Движение: Двор', severity: 'alarm' });
    expect(tg.sendToUsers.mock.calls[0][1].payload.message).toMatch(/^Видео получить не удалось: камера не отвечает или недоступна/);
    expect(tg.sendPhotosToUsers).not.toHaveBeenCalled();
    expect(text).toContain('оповещение без видео: доставлено 1 из 1, кадр нет свежего');
    expect(service.getStats().noVideoAlerts).toBe(1);
    expect(text).not.toContain('secret');
    expect(service.getStats().clipsFailed).toBe(1);
  });

  test('зависшая камера: ffmpeg останавливается по таймауту, причина в ошибке', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    process.env.LOG_LEVEL = 'dev_video';
    logger.initLogging();
    const { service, tg, calls } = setup({ spawnOpts: { delay: 10 ** 9 } });
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    // ffmpeg запускается после проверки версии (асинхронно) — ждём сам запуск
    for (let i = 0; i < 50 && !calls.length; i++) await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(1);
    const lines = () => videoLines().join('\n');
    expect(lines()).toContain('ffmpeg запущен');
    jest.advanceTimersByTime(33000);
    jest.useRealTimers();
    await service.whenIdle();
    expect(lines()).toContain('принудительная остановка');
    expect(lines()).toContain('ошибка: ffmpeg: нет видео за 33 с (камера не отвечает)');
    expect(tg.sendVideoToUsers).not.toHaveBeenCalled();
    expect(service.getStats().active).toEqual([]);
  });

  test('решение пишется раньше запуска ffmpeg', async () => {
    process.env.LOG_LEVEL = 'dev_video';
    logger.initLogging();
    const { service } = setup();
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    const lines = videoLines();
    expect(lines.findIndex((l) => l.includes('решение: started'))).toBeLessThan(lines.findIndex((l) => l.includes('запрос видео')));
  });

  test('без видео прикладывается свежий кадр камеры; старый — нет', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
    const a = setup({ spawnOpts: { code: 1 }, frame: { jpeg, timestamp: Date.now() - 5000 } });
    await a.service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await a.service.whenIdle();
    expect(a.tg.sendPhotosToUsers).toHaveBeenCalledTimes(1);
    expect(a.tg.sendPhotosToUsers.mock.calls[0][1][0].jpeg).toBe(jpeg);
    const b = setup({ spawnOpts: { code: 1 }, frame: { jpeg, timestamp: Date.now() - 600000 } });
    await b.service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await b.service.whenIdle();
    expect(b.tg.sendPhotosToUsers).not.toHaveBeenCalled();
  });

  test('ошибка Telegram — не повод для оповещения «без видео»', async () => {
    const tg = {
      sendVideoToUsers: jest.fn(async () => { throw new Error('сеть'); }),
      sendToUsers: jest.fn(async () => 1),
      sendPhotosToUsers: jest.fn(async () => 1),
    };
    const { service } = setup({ telegram: tg });
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    expect(tg.sendToUsers).not.toHaveBeenCalled();
    expect(service.getStats()).toMatchObject({ clipsKept: 1, clipsFailed: 1 });
  });

  test.each([
    [4, ['-stimeout', '10000000']],
    [6, ['-timeout', '10000000']],
    [null, []],
  ])('таймаут RTSP для ffmpeg %s: %j', async (major, expected) => {
    const { service, calls } = setup({ major });
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    const args = calls[0].args;
    const at = args.indexOf('-rtsp_transport');
    expect(args.slice(at - expected.length, at)).toEqual(expected);
    expect(args.includes('-stimeout') || args.includes('-timeout')).toBe(expected.length > 0);
  });

  test('таймаут в FFMPEG_EXTRA_ARGS не дублируется', async () => {
    const { service, calls } = setup({ major: 6, extra: '-timeout 5000000' });
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    expect(calls[0].args.filter((a) => a === '-timeout')).toHaveLength(1);
  });

  test('parseFfmpegMajor', () => {
    expect(parseFfmpegMajor('ffmpeg version 4.4.2-0ubuntu0.22.04.1 Copyright (c) 2000-2021')).toBe(4);
    expect(parseFfmpegMajor('ffmpeg version n6.1.1 Copyright')).toBe(6);
    expect(parseFfmpegMajor('ffmpeg version 7.0-static https://johnvansickle.com')).toBe(7);
    expect(parseFfmpegMajor('ffmpeg version N-112345-gabcdef Copyright')).toBe(99);
    expect(parseFfmpegMajor('ffmpeg version 2024-01-01-git-abc-full_build')).toBe(99);
    expect(parseFfmpegMajor('что-то другое')).toBeNull();
  });

  test('uploadTimeoutMs растёт с размером клипа', () => {
    expect(uploadTimeoutMs(0, 500)).toBe(120000);
    expect(uploadTimeoutMs(1250000, 500)).toBe(140000);           // 10 Мбит при 500 кбит/с — 20 с
    expect(uploadTimeoutMs(49 * 1048576, 500)).toBeGreaterThan(900000);
    expect(uploadTimeoutMs(49 * 1048576, 250)).toBeGreaterThan(uploadTimeoutMs(49 * 1048576, 500));
    // Значения по умолчанию из conf.env
    const { loadClipConfig } = require('../../services/motionClipService');
    expect(loadClipConfig({}).uploadMinKbit).toBe(500);
  });

  test('пустой файл от ffmpeg — ошибка, а не пустой клип в хранилище', async () => {
    const { service, tg, dir } = setup({ spawnOpts: { bytes: 0 } });
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    expect(tg.sendVideoToUsers).not.toHaveBeenCalled();
    expect(tg.sendToUsers.mock.calls[0][1].payload.message).toContain('камера не отдала ни одного кадра');
    expect(fs.existsSync(path.join(dir, 'keep', 'cam01'))).toBe(false);
    expect(service.getStats().clipsFailed).toBe(1);
  });

  test('без Telegram и без получателей клип всё равно сохраняется', async () => {
    process.env.LOG_LEVEL = 'dev_video';
    logger.initLogging();
    const a = setup({ telegram: null });
    await a.service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await a.service.whenIdle();
    expect(a.service.getStats().clipsKept).toBe(1);
    const b = setup({ users: [] });
    await b.service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await b.service.whenIdle();
    expect(b.tg.sendVideoToUsers).not.toHaveBeenCalled();
    expect(b.service.getStats().clipsKept).toBe(1);
    const text = videoLines().join('\n');
    expect(text).toContain('бот не запущен');
    expect(text).toContain('получатели: нет');
  });

  test('без CLIP_KEEP_DIR клип удаляется после отправки', async () => {
    process.env.LOG_LEVEL = 'dev_video';
    logger.initLogging();
    const { service, dir } = setup({ keep: false });
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    expect(fs.readdirSync(path.join(dir, 'tmp'))).toEqual([]);
    expect(videoLines().join('\n')).toContain('на диск не сохраняется');
  });

  test('саботаж: текстовое оповещение, без ffmpeg', async () => {
    const { service, calls, tg } = setup();
    expect(await service.handleEvent('cam01', { type: 'shelteralarm', state: 'active' })).toBe('tamper');
    await service.whenIdle();
    expect(calls).toHaveLength(0);
    expect(tg.sendToUsers).toHaveBeenCalledTimes(1);
    expect(await service.handleEvent('cam01', { type: 'shelteralarm', state: 'active' })).toBe('cooldown');
  });

  test('parseCameraEvent: XML и JSON', () => {
    expect(parseCameraEvent(Buffer.from('<EventNotificationAlert><eventType>VMD</eventType><eventState>active</eventState>')))
      .toEqual({ type: 'VMD', state: 'active' });
    expect(parseCameraEvent(Buffer.from('{"eventType":"nodered","eventState":"active"}')))
      .toEqual({ type: 'nodered', state: 'active' });
  });
});

describe('POST /camera-events', () => {
  let server;
  let base;
  const service = { checkToken: (t) => t === 'tok', handleEvent: jest.fn(async () => 'started') };

  beforeAll(async () => {
    const app = express();
    app.use('/camera-events', createCameraEventsRouter(service));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}/camera-events`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  test('верный токен: 200 и событие передано сервису; неверный — 404', async () => {
    const ok = await fetch(`${base}/tok/cam01`, {
      method: 'POST', headers: { 'content-type': 'application/xml' },
      body: '<eventType>VMD</eventType><eventState>active</eventState>',
    });
    expect(ok.status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(service.handleEvent).toHaveBeenCalledWith('cam01', { type: 'VMD', state: 'active' });
    const bad = await fetch(`${base}/wrong/cam01`, { method: 'POST', body: 'x' });
    expect(bad.status).toBe(404);
  });
});
