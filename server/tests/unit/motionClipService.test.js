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
  createMotionClipService, createCameraEventsRouter, parseCameraEvent,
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

function setup({ spawnOpts, users = [{ username: 'anna', telegram: { chatId: 1 } }], telegram, keep = true, cooldownSec = 60 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-'));
  const { spawn, calls } = fakeSpawn(spawnOpts);
  const tg = telegram === undefined ? {
    sendVideoToUsers: jest.fn(async (u) => u.length),
    sendToUsers: jest.fn(async (u) => u.length),
  } : telegram;
  const service = createMotionClipService({
    spawn,
    loadVideo: () => ({ ffmpegPath: 'ffmpeg' }),
    loadCameraList: () => ({ cameras: [CAMERA] }),
    getTelegram: () => tg,
    getUsers: async () => users,
  });
  service.init({
    token: 'tok', eventTypes: ['vmd'], tamperTypes: ['shelteralarm'], tamperCooldownSec: 300,
    seconds: 3, cooldownSec, maxParallel: 2, transcode: false,
    tmpDir: path.join(dir, 'tmp'), keepDir: keep ? path.join(dir, 'keep') : '',
    keepDays: 7, keepMaxMb: 0, keepSweepMin: 60, maxMb: 49,
  });
  return { service, calls, tg, dir };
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

  test('движение: запись, отправка, сохранение; tmp очищается', async () => {
    const { service, calls, tg, dir } = setup();
    expect(await service.handleEvent('cam01', { type: 'VMD', state: 'active' })).toBe('started');
    await service.whenIdle();
    expect(calls).toHaveLength(1);
    expect(tg.sendVideoToUsers).toHaveBeenCalledTimes(1);
    const [, video, opts] = tg.sendVideoToUsers.mock.calls[0];
    expect(video.length).toBe(2048);
    expect(opts.filename).toBe('cam01.mp4');
    expect(opts.tag).toMatch(/cam01#1$/);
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
      'видео получено: 0.00 МБ', 'получатели: anna', 'Telegram: отправка', 'Telegram: доставлено 1 из 1',
      'сохранено на диск:', 'итог: чатов 1']) {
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
    expect(text).not.toContain('secret');
    expect(service.getStats().clipsFailed).toBe(1);
  });

  test('зависшая камера: ffmpeg останавливается по таймауту, причина в ошибке', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    process.env.LOG_LEVEL = 'dev_video';
    logger.initLogging();
    const { service, tg } = setup({ spawnOpts: { delay: 10 ** 9 } });
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await Promise.resolve();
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

  test('пустой файл от ffmpeg — ошибка, а не пустой клип в хранилище', async () => {
    const { service, tg, dir } = setup({ spawnOpts: { bytes: 0 } });
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    expect(tg.sendVideoToUsers).not.toHaveBeenCalled();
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
