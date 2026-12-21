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
  createMotionClipService, createCameraEventsRouter, parseCameraEvent, parseFfmpegMajor, uploadTimeoutMs, maskEventUrl,
  ffprobePath, loadClipConfig,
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
  spawnOpts, users = [{ username: 'anna', dID: 'igumen', telegram: { chatId: 1 } }], telegram, keep = true, cooldownSec = 60,
  major = 4, frame = null, extra = '', alerts = {}, modes = ['home'], now = Date.now,
  probe = async () => 3, inputArgs = '',
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-'));
  const { spawn, calls } = fakeSpawn(spawnOpts);
  const tg = telegram === undefined ? {
    sendVideoToUsers: jest.fn(async (u) => u.length),
    sendToUsers: jest.fn(async (u) => u.length),
    sendPhotosToUsers: jest.fn(async (u) => u.length),
  } : telegram;
  const opened = [];
  const notifyWeb = jest.fn(async () => ({ recipients: { ws: 1 } }));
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
    getDIDs: async () => ['igumen'],
    getAlertSettings: async (dID, cameraId) => alerts[cameraId],
    getModes: async () => modes,
    notifyWeb,
    now,
    probeDuration: probe,
  });
  service.init({
    token: 'tok', eventTypes: ['vmd'], tamperTypes: ['shelteralarm'], tamperCooldownSec: 300,
    seconds: 3, cooldownSec, maxParallel: 2, transcode: false,
    tmpDir: path.join(dir, 'tmp'), keepDir: keep ? path.join(dir, 'keep') : '',
    keepDays: 7, keepMaxMb: 0, keepSweepMin: 60, maxMb: 49, rtspTimeoutSec: 10, uploadMinKbit: 500, inputArgs,
  });
  return { service, calls, tg, dir, opened, notifyWeb };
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
      'видео получено: 0.00 МБ', 'сохранено на диск:', 'получатели Telegram: anna(igumen)', 'Telegram: отправка', 'Telegram: доставлено 1 из 1',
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
    expect(text).toMatch(/#5: решение: cooldown — клип этой камеры ещё пишется/);
  });

  test('повторы в паузе: в журнале только первое, остальные — одной строкой итога', async () => {
    process.env.LOG_LEVEL = 'dev_video';
    logger.initLogging();
    let clock = 1000000;
    const { service } = setup({ now: () => clock });
    const vmd = { type: 'VMD', state: 'active' };
    expect(await service.handleEvent('cam01', vmd)).toBe('started');
    await service.whenIdle();
    clock += 1000;
    expect(await service.handleEvent('cam01', vmd)).toBe('cooldown'); // первое в паузе — с объяснением
    const before = videoLines().length;
    for (let i = 0; i < 50; i++) {
      clock += 700;
      expect(service.isRepeat('cam01', vmd)).toBe(true);
      expect(await service.handleEvent('cam01', vmd)).toBe('cooldown');
    }
    expect(videoLines().length).toBe(before); // 50 повторов — ни одной строки
    expect(service.isRepeat('cam01', { type: 'shelteralarm', state: 'active' })).toBe(false); // саботаж не глушится
    expect(service.getStats()).toMatchObject({ cooldown: 51, events: 52, started: 1 });
    // Пауза кончилась: новое событие запускает оповещение, перед ним — итог
    clock += 60000;
    expect(service.isRepeat('cam01', vmd)).toBe(false);
    expect(await service.handleEvent('cam01', vmd)).toBe('started');
    await service.whenIdle();
    const text = videoLines().join('\n');
    expect(text).toMatch(/#2: пауза камеры: осталось \d+ с/);
    expect(text).toMatch(/#2: дальнейшие повторные события в эту паузу в журнал не пишутся/);
    expect(text).toMatch(/cam01: пропущено 50 повторных событий за паузу\n.*cam01#3: событие VMD/);
    expect(text).not.toMatch(/cam01#[4-9]/);
  });

  test('повторы в паузе: итог пишется и без нового события (таймер конца паузы)', async () => {
    process.env.LOG_LEVEL = 'dev_video';
    logger.initLogging();
    const { service } = setup({ cooldownSec: 1 });
    const vmd = { type: 'VMD', state: 'active' };
    await service.handleEvent('cam01', vmd);
    await service.whenIdle();
    await service.handleEvent('cam01', vmd);
    await service.handleEvent('cam01', vmd);
    await service.handleEvent('cam01', vmd);
    expect(videoLines().join('\n')).not.toMatch(/пропущено/);
    await new Promise((r) => setTimeout(r, 2500)); // таймер — через 1 с после первого повтора; запас на нагрузку
    expect(videoLines().join('\n')).toMatch(/cam01: пропущено 2 повторных событий за паузу/);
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

  test('CLIP_INPUT_ARGS — перед -i, только для клипов; таймаут в них не дублируется', async () => {
    expect(loadClipConfig({ CLIP_INPUT_ARGS: ' -use_wallclock_as_timestamps 1 ' }).inputArgs).toBe('-use_wallclock_as_timestamps 1');
    expect(loadClipConfig({}).inputArgs).toBe('');
    const { service, calls } = setup({ major: 6, inputArgs: '-fflags +genpts' });
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    const args = calls[0].args;
    const i = args.indexOf('-i');
    expect(args.slice(args.indexOf('-fflags'), args.indexOf('-fflags') + 2)).toEqual(['-fflags', '+genpts']);
    expect(args.indexOf('-fflags')).toBeLessThan(i);
    expect(args).toContain('-timeout');
    const t = setup({ major: 6, inputArgs: '-timeout 3000000' });
    await t.service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await t.service.whenIdle();
    expect(t.calls[0].args.filter((a) => a === '-timeout')).toHaveLength(1);
  });

  test('длительность клипа: строка dev_video; расхождение > 30 % — предупреждение info', async () => {
    process.env.LOG_LEVEL = 'info,dev_video';
    logger.initLogging();
    const probe = jest.fn(async () => 1.5); // CLIP_SECONDS=3 в setup
    const { service, tg } = setup({ probe });
    await service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await service.whenIdle();
    expect(probe).toHaveBeenCalledWith('ffprobe', expect.stringMatching(/cam01-.*\.mp4$/));
    const all = out.mock.calls.map((c) => String(c[0])).join('\n');
    expect(all).toMatch(/cam01#1: длительность 1\.5 с из CLIP_SECONDS=3/);
    expect(all).toMatch(/^.*cam01: клип 1\.5 с вместо 3 с — проверьте часы камеры.*CLIP_INPUT_ARGS/m);
    expect(all).not.toMatch(/\[VIDEO\].*клип 1\.5 с вместо/);
    expect(tg.sendVideoToUsers).toHaveBeenCalledTimes(1); // отправке не мешает
  });

  test('длительность в пределах 30 % — без предупреждения; ffprobe недоступен — клип всё равно уходит', async () => {
    process.env.LOG_LEVEL = 'info,dev_video';
    logger.initLogging();
    const ok = setup({ probe: async () => 2.4 });
    await ok.service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await ok.service.whenIdle();
    expect(out.mock.calls.some((c) => /вместо/.test(String(c[0])))).toBe(false);
    const bad = setup({ probe: async () => { throw new Error('ffprobe не найден'); } });
    await bad.service.handleEvent('cam01', { type: 'VMD', state: 'active' });
    await bad.service.whenIdle();
    expect(videoLines().join('\n')).toMatch(/cam01#1: длительность клипа не определена: ffprobe не найден/);
    expect(bad.tg.sendVideoToUsers).toHaveBeenCalledTimes(1);
  });

  test('видео по запросу: клип только в чат запроса, паузу движения не занимает; повтор и предел ffmpeg — отказ', async () => {
    const { service, tg, calls } = setup({ keep: true, spawnOpts: { delay: 30 } });
    const chat = [{ username: 'olga', dID: 'igumen', telegram: { chatId: 7 } }];
    expect(service.recordOnDemand('cam01', chat)).toEqual({ ok: true, seconds: 3 });
    expect(service.recordOnDemand('cam01', chat)).toMatchObject({ ok: false, reason: expect.stringMatching(/уже записывается/) });
    expect(service.recordOnDemand('camX', chat)).toMatchObject({ ok: false, reason: expect.stringMatching(/нет в cameras\.json/) });
    // движение в это время всё равно запускает своё оповещение
    expect(await service.handleEvent('cam01', { type: 'VMD', state: 'active' })).toBe('started');
    await service.whenIdle();
    expect(calls).toHaveLength(2);
    const byChat = tg.sendVideoToUsers.mock.calls.find(([u]) => u[0].username === 'olga');
    expect(byChat[2].caption).toContain('видео по запросу');
    expect(service.recordOnDemand('cam01', chat)).toEqual({ ok: true, seconds: 3 }); // запись кончилась — снова можно
    await service.whenIdle();
  });

  test('видео по запросу: камера не отдала видео — текст в чат; видео выключено — отказ', async () => {
    const { service, tg } = setup({ spawnOpts: { code: 1 } });
    service.recordOnDemand('cam01', [{ username: 'olga', telegram: { chatId: 7 } }]);
    await service.whenIdle();
    expect(tg.sendToUsers).toHaveBeenCalledWith([expect.objectContaining({ username: 'olga' })],
      expect.objectContaining({ payload: expect.objectContaining({ message: expect.stringMatching(/Видео получить не удалось/) }) }));
    expect(createMotionClipService().recordOnDemand('cam01', [])).toMatchObject({ ok: false, reason: 'видео на сервере выключено' });
  });

  test('ffprobePath — рядом с ffmpeg', () => {
    expect(ffprobePath('ffmpeg')).toBe('ffprobe');
    expect(ffprobePath('/usr/bin/ffmpeg')).toBe('/usr/bin/ffprobe');
    expect(ffprobePath('/opt/ff/ffmpeg.exe')).toBe('/opt/ff/ffprobe.exe');
    expect(ffprobePath('./bin/ffmpeg')).toBe('bin/ffprobe');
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
    expect(text).toContain('получатели Telegram: нет');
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

describe('/camera-events: нераспознанные запросы и неверный токен в журнале', () => {
  let server;
  let base;
  let clock;
  let errs;
  const saved = process.env.LOG_LEVEL;
  const service = { checkToken: (t) => t === 'tok', handleEvent: jest.fn(async () => 'started'), getStats: () => ({ enabled: true }) };

  beforeAll(async () => {
    const app = express();
    app.use('/camera-events', createCameraEventsRouter(service, { now: () => clock }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}/camera-events`;
  });
  afterAll(() => new Promise((r) => server.close(r)));
  beforeEach(() => {
    clock = (clock || 0) + 600000; // каждый тест — через 10 минут после прошлого: ограничение частоты не мешает
    process.env.LOG_LEVEL = 'info'; // ошибки видны без dev_video
    logger.initLogging();
    errs = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    process.env.LOG_LEVEL = saved;
    logger.initLogging();
    jest.restoreAllMocks();
  });

  const lines = () => errs.mock.calls.map((c) => String(c[0]));

  test('GET: 404 и строка уровня error, токен скрыт', async () => {
    const r = await fetch(`${base}/tok/cam01`);
    expect(r.status).toBe(404);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/^\[ERROR\] .*не распознан запрос камеры: GET \/camera-events\/\*\*\*\/cam01 от .*ожидается POST \/camera-events\/<токен>\/<камера>/);
    expect(lines()[0]).not.toContain('tok/');
  });

  test('лишний сегмент и пустая камера: 404 и строка; вторая в течение минуты не пишется', async () => {
    const r1 = await fetch(`${base}/tok/cam01/extra`, { method: 'POST', body: 'x' });
    expect(r1.status).toBe(404);
    const r2 = await fetch(`${base}/tok/`, { method: 'POST', body: 'x' });
    expect(r2.status).toBe(404);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain('POST /camera-events/***/cam01/extra');
    clock += 61000;
    await fetch(`${base}/tok/cam01/extra`, { method: 'POST', body: 'x' });
    expect(lines()).toHaveLength(2);
    expect(service.handleEvent).not.toHaveBeenCalled();
  });

  test('неверный токен: 404 и строка уровня error с подсказкой, повтор за минуту не пишется', async () => {
    const r = await fetch(`${base}/wrong-secret/cam01`, { method: 'POST', body: 'x' });
    expect(r.status).toBe(404);
    await fetch(`${base}/wrong-secret/cam01`, { method: 'POST', body: 'x' });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatch(/^\[ERROR\] .*неверным токеном .*камера «cam01».*CAMERA_EVENT_TOKEN/);
    expect(lines()[0]).not.toContain('wrong-secret');
  });

  test('повтор в паузе: «получено событие» не пишется, событие уходит в счётчик', async () => {
    process.env.LOG_LEVEL = 'info,dev_video';
    logger.initLogging();
    const out = jest.spyOn(console, 'log').mockImplementation(() => {});
    const app = express();
    const svc = { checkToken: () => true, isRepeat: () => true, handleEvent: jest.fn(async () => 'cooldown') };
    app.use('/camera-events', createCameraEventsRouter(svc));
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/camera-events/tok/cam01`, {
        method: 'POST', body: '<eventType>VMD</eventType><eventState>active</eventState>',
      });
      expect(r.status).toBe(200);
      await new Promise((res) => setTimeout(res, 20));
      expect(svc.handleEvent).toHaveBeenCalledWith('cam01', { type: 'VMD', state: 'active' });
      expect(out.mock.calls.some((c) => String(c[0]).includes('получено событие'))).toBe(false);
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  test('maskEventUrl: первый сегмент скрыт всегда', () => {
    expect(maskEventUrl('/camera-events/abc123/cam01?x=1')).toBe('/camera-events/***/cam01?x=1');
    expect(maskEventUrl('/camera-events/abc123')).toBe('/camera-events/***');
    expect(maskEventUrl('/camera-events')).toBe('/camera-events');
    expect(maskEventUrl('/abc/cam01')).toBe('/***/cam01');
  });
});

describe('motionClipService — настройки камеры (что делать при движении)', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  const FRAME = () => ({ jpeg: Buffer.from('jpg'), timestamp: Date.now() });
  const event = { type: 'VMD', state: 'active' };

  test('всё выключено — ffmpeg не запускается, пауза не занимается', async () => {
    const { service, calls, tg, notifyWeb } = setup({ alerts: { cam01: { notify: false, photo: false, video: false } } });
    expect(await service.handleEvent('cam01', event)).toBe('off');
    await service.whenIdle();
    expect(calls).toHaveLength(0);
    expect(tg.sendToUsers).not.toHaveBeenCalled();
    expect(notifyWeb).not.toHaveBeenCalled();
    expect(service.getStats().switchedOff).toBe(1);
  });

  test('только текст в приложение и Telegram (both) — без видео и кадра', async () => {
    const { service, calls, tg, notifyWeb } = setup({
      frame: FRAME(), alerts: { cam01: { notify: true, photo: false, video: false, channel: 'both' } },
    });
    expect(await service.handleEvent('cam01', event)).toBe('started');
    await service.whenIdle();
    expect(calls).toHaveLength(0);
    expect(notifyWeb).toHaveBeenCalledTimes(1);
    const msg = notifyWeb.mock.calls[0][0];
    expect(msg).toMatchObject({ type: 'message', request: 'notify', name: 'igumen', payload: { level: 1, severity: 'alarm', title: 'Движение: Двор' } });
    expect(tg.sendToUsers).toHaveBeenCalledTimes(1);
    expect(tg.sendToUsers.mock.calls[0][0].map((u) => u.username)).toEqual(['anna']);
    expect(tg.sendPhotosToUsers).not.toHaveBeenCalled();
    expect(tg.sendVideoToUsers).not.toHaveBeenCalled();
  });

  test('своё сообщение — в приложении и в Telegram вместо стандартного', async () => {
    const { service, tg, notifyWeb } = setup({ alerts: { cam01: { notify: true, video: false, channel: 'both', message: 'Кто-то у ворот' } } });
    await service.handleEvent('cam01', event);
    await service.whenIdle();
    expect(notifyWeb.mock.calls[0][0].payload.message).toMatch(/^Кто-то у ворот \d/);
    expect(tg.sendToUsers.mock.calls[0][1].payload.message).toMatch(/^Кто-то у ворот\n/);
  });

  test('канал web — текст только в приложение', async () => {
    const { service, tg, notifyWeb } = setup({ alerts: { cam01: { notify: true, video: false, channel: 'web' } } });
    await service.handleEvent('cam01', event);
    await service.whenIdle();
    expect(notifyWeb).toHaveBeenCalledTimes(1);
    expect(tg.sendToUsers).not.toHaveBeenCalled();
  });

  test('кадр + видео: кадр сразу, видео после записи', async () => {
    const { service, calls, tg } = setup({ frame: FRAME(), alerts: { cam01: { photo: true, video: true } } });
    await service.handleEvent('cam01', event);
    await service.whenIdle();
    expect(tg.sendPhotosToUsers).toHaveBeenCalledTimes(1);
    expect(tg.sendPhotosToUsers.mock.calls[0][1][0].caption).toContain('Двор: движение');
    expect(calls).toHaveLength(1);
    expect(tg.sendVideoToUsers).toHaveBeenCalledTimes(1);
    expect(service.getStats()).toMatchObject({ photosSent: 1, clipsSent: 1 });
  });

  test('видео не записалось, кадр уже отправлен — второй кадр не прикладывается', async () => {
    const { service, tg } = setup({
      spawnOpts: { code: 1 }, frame: FRAME(), alerts: { cam01: { photo: true, video: true } },
    });
    await service.handleEvent('cam01', event);
    await service.whenIdle();
    expect(tg.sendPhotosToUsers).toHaveBeenCalledTimes(1); // только «скриншот»
    expect(tg.sendToUsers.mock.calls[0][1].payload.message).toContain('Видео получить не удалось');
  });

  test('режимы: нужна «Охрана», включено «Все дома» — off; включена — started', async () => {
    const alerts = { cam01: { video: true, modes: ['guard'] } };
    const a = setup({ alerts, modes: ['home'] });
    expect(await a.service.handleEvent('cam01', event)).toBe('off');
    const b = setup({ alerts, modes: ['guard', 'eco'] });
    expect(await b.service.handleEvent('cam01', event)).toBe('started');
    await b.service.whenIdle();
    expect(b.calls).toHaveLength(1);
  });

  test('время суток: вне интервала — off', async () => {
    const msk = new Date(Date.now() + 3 * 3600000);
    const h = msk.getUTCHours();
    const other = (h + 12) % 24;
    const pad = (n) => String(n).padStart(2, '0');
    const { service } = setup({ alerts: { cam01: { video: true, intervals: [{ from: `${pad(other)}:00`, to: `${pad(other)}:30` }] } } });
    expect(await service.handleEvent('cam01', event)).toBe('off');
  });

  test('ошибка чтения настроек — поведение по умолчанию (видео)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-'));
    const { spawn, calls } = fakeSpawn();
    const service = createMotionClipService({
      spawn,
      loadVideo: () => ({ ffmpegPath: 'ffmpeg' }),
      ffmpegVersion: async () => 6,
      getFrame: () => null,
      loadCameraList: () => ({ cameras: [CAMERA] }),
      getTelegram: () => ({ sendVideoToUsers: jest.fn(async (u) => u.length), sendToUsers: jest.fn(async () => 1) }),
      getUsers: async () => [{ username: 'anna', dID: 'igumen', telegram: { chatId: 1 } }],
      getDIDs: async () => ['igumen'],
      getAlertSettings: async () => { throw new Error('битый JSON'); },
      notifyWeb: jest.fn(),
    });
    service.init({
      token: 'tok', eventTypes: ['vmd'], tamperTypes: [], tamperCooldownSec: 300, seconds: 3, cooldownSec: 60, maxParallel: 2,
      transcode: false, tmpDir: path.join(dir, 'tmp'), keepDir: '', keepDays: 7, keepMaxMb: 0, keepSweepMin: 60, maxMb: 49,
      rtspTimeoutSec: 10, uploadMinKbit: 500,
    });
    expect(await service.handleEvent('cam01', event)).toBe('started');
    await service.whenIdle();
    expect(calls).toHaveLength(1);
  });

  test('два объекта камеры: у каждого свои настройки', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-'));
    const { spawn, calls } = fakeSpawn();
    const tg = { sendVideoToUsers: jest.fn(async (u) => u.length), sendToUsers: jest.fn(async (u) => u.length), sendPhotosToUsers: jest.fn() };
    const settings = { igumen: { notify: true, video: false, channel: 'telegram' }, dacha: { video: true } };
    const service = createMotionClipService({
      spawn,
      loadVideo: () => ({ ffmpegPath: 'ffmpeg' }),
      ffmpegVersion: async () => 6,
      getFrame: () => null,
      loadCameraList: () => ({ cameras: [{ ...CAMERA, dIDs: ['igumen', 'dacha'] }] }),
      getTelegram: () => tg,
      getUsers: async () => [
        { username: 'anna', dID: 'igumen', telegram: { chatId: 1 } },
        { username: 'boris', dID: 'dacha', telegram: { chatId: 2 } },
      ],
      getDIDs: async () => ['igumen', 'dacha'],
      getAlertSettings: async (dID) => settings[dID],
      notifyWeb: jest.fn(),
    });
    service.init({
      token: 'tok', eventTypes: ['vmd'], tamperTypes: [], tamperCooldownSec: 300, seconds: 3, cooldownSec: 60, maxParallel: 2,
      transcode: false, tmpDir: path.join(dir, 'tmp'), keepDir: '', keepDays: 7, keepMaxMb: 0, keepSweepMin: 60, maxMb: 49,
      rtspTimeoutSec: 10, uploadMinKbit: 500,
    });
    await service.handleEvent('cam01', event);
    await service.whenIdle();
    expect(tg.sendToUsers.mock.calls.map((c) => c[0].map((u) => u.username))).toEqual([['anna']]);
    expect(calls).toHaveLength(1);
    expect(tg.sendVideoToUsers.mock.calls[0][0].map((u) => u.username)).toEqual(['boris']);
  });
});
