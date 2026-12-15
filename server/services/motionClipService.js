// services/motionClipService.js
// События камеры → Telegram: видеоклип по движению и текстовое оповещение о саботаже.
//
// 1) Камера (HiWatch DS-I200(E): Событие → Настройка сигнала тревоги → Сервер сигналов тревоги)
//    шлёт POST /camera-events/<токен>/<id камеры>.
// 2) Движение (CAMERA_EVENT_TYPES): сервис записывает CLIP_SECONDS секунд из RTSP камеры отдельным
//    ffmpeg во временный файл и отправляет его подписчикам. Если задан CLIP_KEEP_DIR, клип остаётся на
//    диске (<CLIP_KEEP_DIR>/<камера>/<дата>/<ЧЧ-ММ-СС-мс>.mp4) и удаляется по сроку CLIP_KEEP_DAYS / размеру
//    CLIP_KEEP_MAX_MB; без CLIP_KEEP_DIR файл удаляется сразу после отправки.
//    То же событие может прислать и NodeRED: POST на тот же URL с телом {"eventType":"nodered","eventState":"active"}
//    (тип нужно добавить в CAMERA_EVENT_TYPES).
// 3) Саботаж (CAMERA_TAMPER_TYPES: закрыт объектив, сбит угол, расфокус): видео не пишется,
//    подписчикам уходит текстовое оповещение со звуком, не чаще раза в CAMERA_TAMPER_COOLDOWN_SEC.
// Подписчики камеры: чат привязан, оповещения не выключены (/mute), учётная запись не отключена,
// dID и уровень подходят камере (как в videoHub.canView).
//
// Камеры берутся из cameras.json (videoConfig.loadCameras): id в URL — это id камеры оттуда.
// Источник "test" тоже работает: ffmpeg генерирует тестовую картинку — можно проверить цепочку без камеры.
//
// conf.env:
//   CAMERA_EVENT_TOKEN          — секрет в URL (openssl rand -hex 16). Не задан — приём событий выключен
//   CAMERA_EVENT_TYPES          — события, на которые пишется клип, через запятую или * (по умолчанию vmd,fielddetection,linedetection)
//   CAMERA_TAMPER_TYPES         — события саботажа (по умолчанию shelteralarm,tamperdetection); пустое значение — оповещения выключены
//   CAMERA_TAMPER_COOLDOWN_SEC  — пауза между оповещениями о саботаже одной камеры (по умолчанию 300)
//   CLIP_SECONDS                — длина клипа, 3–60 (по умолчанию 10)
//   CLIP_COOLDOWN_SEC           — пауза между клипами одной камеры (по умолчанию 60)
//   CLIP_MAX_PARALLEL           — сколько клипов пишется одновременно (по умолчанию 2)
//   CLIP_TRANSCODE              — true: перекодировать в H.264 (нужно, если камера отдаёт H.265; грузит CPU)
//   CLIP_TMP_DIR                — каталог временных файлов (по умолчанию ./tmp/motion-clips; не tmpDir видеоархива!)
//   CLIP_KEEP_DIR               — где хранить клипы (не совпадает с CLIP_TMP_DIR); пусто — не хранить
//   CLIP_KEEP_DAYS              — срок хранения клипов, дней (по умолчанию 7, 0 — без ограничения по сроку)
//   CLIP_KEEP_MAX_MB            — общий лимит хранилища клипов, МБ (0 — без лимита); при превышении удаляются самые старые
//   CLIP_KEEP_SWEEP_MIN         — как часто чистить хранилище, минут (по умолчанию 60)
'use strict';

const { spawn: nodeSpawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const express = require('express');
const logger = require('./logger.js');
logger.initLogging();
const { loadVideoConfig, loadCameras } = require('./videoConfig.js');
const { maskUrl } = require('./videoStreamService.js');

const TAG = '[motionClipService]';
const HEAD_BYTES = 64 * 1024;       // событие — в начале тела; картинку из multipart читать не нужно
const TELEGRAM_LIMIT_MB = 49;       // Bot API: файл до 50 МБ
const KILL_GRACE_MS = 30000;        // запас на подключение к RTSP сверх длины клипа

const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function loadClipConfig(env = process.env) {
  const int = (v, d, min = 0, max = Infinity) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n >= min && n <= max ? n : d;
  };
  const bool = (v, d) => (v === undefined || v === '' ? d : String(v).toLowerCase() === 'true');
  const list = (v, d) => String(v === undefined ? d : v).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return {
    token: String(env.CAMERA_EVENT_TOKEN || '').trim(),
    eventTypes: list(env.CAMERA_EVENT_TYPES || undefined, 'vmd,fielddetection,linedetection'),
    // Пустое значение переменной выключает оповещения о саботаже; не задана — значение по умолчанию
    tamperTypes: list(env.CAMERA_TAMPER_TYPES, 'shelteralarm,tamperdetection'),
    tamperCooldownSec: int(env.CAMERA_TAMPER_COOLDOWN_SEC, 300, 0),
    seconds: int(env.CLIP_SECONDS, 10, 3, 60),
    cooldownSec: int(env.CLIP_COOLDOWN_SEC, 60, 0),
    maxParallel: int(env.CLIP_MAX_PARALLEL, 2, 1, 8),
    transcode: bool(env.CLIP_TRANSCODE, false),
    tmpDir: env.CLIP_TMP_DIR || './tmp/motion-clips',
    keepDir: String(env.CLIP_KEEP_DIR || '').trim(),
    keepDays: int(env.CLIP_KEEP_DAYS, 7, 0),
    keepMaxMb: int(env.CLIP_KEEP_MAX_MB, 0, 0),
    keepSweepMin: int(env.CLIP_KEEP_SWEEP_MIN, 60, 1),
    maxMb: TELEGRAM_LIMIT_MB,
  };
}

// Подписчики камеры. Поля пользователя — те же, что использует telegramService:
// telegram.chatId, notify.telegram, disabled, dID, permissionLevel.
// ВНИМАНИЕ: loadUsers() взят из serverapp.js; если у вас для рассылки уведомлений есть готовый
// выбор получателей (как в notificationService) — подставьте его через параметр getUsers.
async function defaultGetUsers(camera) {
  const data = await require('./userStore.js').loadUsers();
  const dIDs = camera.dIDs || [camera.dID];
  return (data?.users || []).filter((u) =>
    !u.disabled &&
    u.telegram?.chatId &&
    u.notify?.telegram !== false &&
    u.permissionLevel >= camera.minLevel &&
    (dIDs.includes('*') || dIDs.includes(u.dID))
  );
}

// Тип и состояние события из тела POST: XML (<eventType>VMD</eventType>), JSON ("eventType":"VMD")
// или multipart с тем и другим. Остальное тело (картинки) не разбираем.
function parseCameraEvent(buffer) {
  const text = Buffer.from(buffer || '').subarray(0, HEAD_BYTES).toString('latin1');
  const pick = (tag) =>
    text.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1]?.trim() ??
    text.match(new RegExp(`"${tag}"\\s*:\\s*"([^"]*)"`))?.[1];
  return { type: pick('eventType'), state: pick('eventState') };
}

function sameToken(input, expected) {
  if (!expected) return false;
  const a = crypto.createHash('sha256').update(String(input)).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function createMotionClipService({
  spawn = nodeSpawn,
  loadConfig = loadClipConfig,
  loadVideo = loadVideoConfig,
  loadCameraList = loadCameras,
  getTelegram = () => require('./telegramService.js').get(),
  getUsers = defaultGetUsers,
  now = Date.now,
} = {}) {
  let config = null;
  const lastStart = new Map();   // cameraId -> время последнего запуска записи клипа
  const lastTamper = new Map();  // cameraId -> время последнего оповещения о саботаже
  const busy = new Set();        // cameraId, у которых запись или отправка клипа ещё идёт
  const running = new Set();     // активные процессы ffmpeg (для stop)
  const pending = new Set();     // активные задачи (для whenIdle)
  let sweepTimer = null;
  const stats = {
    clipsKept: 0, clipsExpired: 0,
    events: 0, ignored: 0, started: 0, clipsSent: 0, clipsFailed: 0,
    tamperAlerts: 0, tamperSent: 0, lastEventAt: null,
  };

  function init(overrideConfig) {
    config = overrideConfig || loadConfig();
    if (!config.token) {
      logger.logInfoMessage(`${TAG} - init: CAMERA_EVENT_TOKEN не задан, приём событий камер выключен`);
      return false;
    }
    try {
      fs.mkdirSync(config.tmpDir, { recursive: true });
      // Остатки от аварийно завершённого сервера: каталог только наш
      for (const name of fs.readdirSync(config.tmpDir)) {
        if (name.endsWith('.mp4')) fs.unlinkSync(path.join(config.tmpDir, name));
      }
    } catch (e) {
      logger.logErrorMessage(`${TAG} - init: каталог ${config.tmpDir}: ${e.message}`);
      config = null;
      return false;
    }
    if (config.keepDir) {
      if (path.resolve(config.keepDir) === path.resolve(config.tmpDir)) {
        logger.logErrorMessage(`${TAG} - init: CLIP_KEEP_DIR совпадает с CLIP_TMP_DIR — хранение клипов выключено`);
        config.keepDir = '';
      } else {
        try {
          fs.mkdirSync(config.keepDir, { recursive: true });
          startSweep();
        } catch (e) {
          logger.logErrorMessage(`${TAG} - init: каталог ${config.keepDir}: ${e.message} — хранение клипов выключено`);
          config.keepDir = '';
        }
      }
    }
    logger.logInfoMessage(
      `${TAG} - init: хранение ${config.keepDir ? `${config.keepDir}, ${config.keepDays || '∞'} дн., лимит ${config.keepMaxMb || '∞'} МБ` : 'выключено'}; ` +
      `клип ${config.seconds} с, пауза ${config.cooldownSec} с, события [${config.eventTypes.join(', ')}], ` +
      `${config.transcode ? 'перекодирование H.264' : 'без перекодирования'}; ` +
      `саботаж ${config.tamperTypes.length ? `[${config.tamperTypes.join(', ')}], пауза ${config.tamperCooldownSec} с` : 'не отслеживается'}`
    );
    return true;
  }

  const checkToken = (token) => Boolean(config?.token) && sameToken(token, config.token);

  // ── Запись клипа ────────────────────────────────────────────────────
  function buildArgs(camera, file) {
    const video = loadVideo();
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    const isTest = camera.source === 'test';
    if (isTest) {
      const t = camera.test || {};
      args.push('-re', '-f', 'lavfi', '-i', `testsrc2=size=${t.size || '1280x720'}:rate=${t.rate || 10}`);
    } else {
      if (video.ffmpegExtraArgs) args.push(...video.ffmpegExtraArgs.split(/\s+/).filter(Boolean));
      args.push('-rtsp_transport', 'tcp', '-i', camera.source);
    }
    args.push('-t', String(config.seconds), '-map', '0:v:0', '-an');
    if (isTest || config.transcode) {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p');
    } else {
      args.push('-c:v', 'copy');
    }
    args.push('-movflags', '+faststart', file);
    return { bin: video.ffmpegPath || 'ffmpeg', args };
  }

  function record(camera, file) {
    const { bin, args } = buildArgs(camera, file);
    logger.logDevMessage(`${TAG} - ${bin} ${args.map(maskUrl).join(' ')}`);
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (e) {
        return reject(e);
      }
      running.add(child);
      let errText = '';
      child.stderr.on('data', (d) => { errText = (errText + d).slice(-2000); });
      child.stderr.on('error', () => {});
      const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* уже завершён */ } },
        config.seconds * 1000 + KILL_GRACE_MS);
      child.on('error', (e) => {
        clearTimeout(killer);
        running.delete(child);
        reject(e.code === 'ENOENT' ? new Error('ffmpeg не найден (FFMPEG_PATH)') : e);
      });
      child.on('close', (code, signal) => {
        clearTimeout(killer);
        running.delete(child);
        if (code === 0) return resolve();
        reject(new Error(`ffmpeg code=${code} signal=${signal || 'none'}: ${maskUrl(errText).trim()}`));
      });
    });
  }

  // ── Отправка клипа ──────────────────────────────────────────────────
  async function send(camera, file, eventTime) {
    const telegram = getTelegram();
    if (!telegram) {
      logger.logErrorMessage(`${TAG} - ${camera.id}: Telegram не запущен, клип не отправлен`);
      return 0;
    }
    const users = await getUsers(camera);
    if (!users.length) {
      logger.logInfoMessage(`${TAG} - ${camera.id}: нет подписчиков, клип не отправлен`);
      return 0;
    }

    const { size } = await fsp.stat(file);
    if (size === 0) throw new Error('ffmpeg создал пустой файл');
    if (size > config.maxMb * 1048576) {
      logger.logErrorMessage(`${TAG} - ${camera.id}: клип ${(size / 1048576).toFixed(1)} МБ больше лимита Telegram`);
      return telegram.sendToUsers(users, {
        name: camera.dID,
        payload: {
          title: `Движение: ${camera.title}`,
          message: `Клип слишком большой для Telegram (${(size / 1048576).toFixed(0)} МБ). Уменьшите CLIP_SECONDS или битрейт камеры.`,
          severity: 'warning',
        },
      });
    }

    const when = new Date(eventTime).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
    const caption = `🚨 <b>Движение: ${escapeHtml(camera.title)}</b>\n🕒 ${escapeHtml(when)} · <i>${escapeHtml(camera.dID)}</i>`;
    const video = await fsp.readFile(file);
    return telegram.sendVideoToUsers(users, video, { caption, filename: `${camera.id}.mp4` });
  }

  // ── Хранилище клипов ────────────────────────────────────────────────
  // <keepDir>/<камера>/<ГГГГ-ММ-ДД по Москве>/<ЧЧ-ММ-СС-мс>.mp4
  async function keepClip(camera, file, eventTime) {
    const stamp = new Date(eventTime + 3 * 3600 * 1000).toISOString(); // МСК, как во всей системе
    const dir = path.join(config.keepDir, camera.id, stamp.slice(0, 10));
    await fsp.mkdir(dir, { recursive: true });
    const dest = path.join(dir, `${stamp.slice(11, 19).replace(/:/g, '-')}-${stamp.slice(20, 23)}.mp4`); // ЧЧ-ММ-СС-мс
    try {
      await fsp.rename(file, dest);
    } catch (e) {
      if (e.code !== 'EXDEV') throw e; // tmp и хранилище на разных дисках
      await fsp.copyFile(file, dest);
    }
    stats.clipsKept++;
    return dest;
  }

  async function listKept() {
    const items = [];
    let cams;
    try { cams = await fsp.readdir(config.keepDir); } catch { return items; }
    for (const cam of cams) {
      const camDir = path.join(config.keepDir, cam);
      let days;
      try { days = await fsp.readdir(camDir); } catch { continue; }
      for (const day of days) {
        const dayDir = path.join(camDir, day);
        let files;
        try { files = await fsp.readdir(dayDir); } catch { continue; }
        for (const name of files) {
          if (!name.endsWith('.mp4')) continue;
          const file = path.join(dayDir, name);
          try {
            const st = await fsp.stat(file);
            items.push({ file, dayDir, size: st.size, mtimeMs: st.mtimeMs });
          } catch { /* файл исчез */ }
        }
      }
    }
    return items;
  }

  // Удаляет клипы старше CLIP_KEEP_DAYS, затем самые старые сверх CLIP_KEEP_MAX_MB; пустые папки дней убирает
  async function sweepKept() {
    if (!config?.keepDir) return 0;
    const items = await listKept();
    let removed = 0;
    const drop = async (it) => {
      try {
        await fsp.unlink(it.file);
        removed++;
        stats.clipsExpired++;
      } catch (e) {
        logger.logErrorMessage(`${TAG} - удаление ${it.file}: ${e.message}`);
      }
    };
    const cutoff = config.keepDays ? now() - config.keepDays * 86400000 : 0;
    const alive = [];
    for (const it of items) {
      if (cutoff && it.mtimeMs < cutoff) await drop(it);
      else alive.push(it);
    }
    if (config.keepMaxMb) {
      const limit = config.keepMaxMb * 1048576;
      let total = alive.reduce((sum, i) => sum + i.size, 0);
      alive.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const it of alive) {
        if (total <= limit) break;
        await drop(it);
        total -= it.size;
      }
    }
    for (const dayDir of new Set(items.map((i) => i.dayDir))) {
      await fsp.rmdir(dayDir).catch(() => {}); // не пустая — останется
    }
    if (removed) logger.logInfoMessage(`${TAG} - хранилище клипов: удалено ${removed}`);
    return removed;
  }

  function startSweep() {
    if (sweepTimer) return;
    const run = () => sweepKept().catch((e) => logger.logErrorMessage(`${TAG} - sweep: ${e.message}`));
    sweepTimer = setInterval(run, config.keepSweepMin * 60000);
    sweepTimer.unref?.();
    run();
  }

  async function processClip(camera, eventTime) {
    const file = path.join(config.tmpDir, `${camera.id}-${eventTime}-${crypto.randomBytes(3).toString('hex')}.mp4`);
    let recorded = false;
    try {
      await record(camera, file);
      recorded = true; // клип записан: сохраняется независимо от результата отправки в Telegram
      const sent = await send(camera, file, eventTime);
      stats.clipsSent += sent;
      logger.logInfoMessage(`${TAG} - ${camera.id}: клип отправлен, чатов ${sent}`);
    } catch (e) {
      stats.clipsFailed++;
      logger.logErrorMessage(`${TAG} - ${camera.id}: ${e.message}`);
    } finally {
      if (recorded && config.keepDir) {
        await keepClip(camera, file, eventTime)
          .then((dest) => logger.logDevMessage(`${TAG} - ${camera.id}: клип сохранён ${dest}`))
          .catch((e) => logger.logErrorMessage(`${TAG} - ${camera.id}: сохранение клипа: ${e.message}`));
      }
      await fsp.unlink(file).catch(() => {}); // временный файл не остаётся ни при каких исходах
    }
  }

  // ── Оповещение о саботаже (текст, без видео) ────────────────────────
  // Видео здесь бесполезно: объектив закрыт или камера сбита в сторону
  async function processTamper(camera, type, eventTime) {
    try {
      const telegram = getTelegram();
      if (!telegram) {
        logger.logErrorMessage(`${TAG} - ${camera.id}: Telegram не запущен, оповещение о саботаже не отправлено`);
        return;
      }
      const users = await getUsers(camera);
      if (!users.length) {
        logger.logInfoMessage(`${TAG} - ${camera.id}: нет подписчиков, оповещение о саботаже не отправлено`);
        return;
      }
      const when = new Date(eventTime).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
      const sent = await telegram.sendToUsers(users, {
        name: camera.dID,
        payload: {
          title: `Саботаж: ${camera.title}`,
          message: `Камера сообщает о закрытии объектива, смене угла обзора или расфокусировке (${type}). ${when}`,
          severity: 'alarm',
        },
      });
      stats.tamperSent += sent;
      logger.logInfoMessage(`${TAG} - ${camera.id}: оповещение о саботаже (${type}) отправлено, чатов ${sent}`);
    } catch (e) {
      logger.logErrorMessage(`${TAG} - ${camera.id}: оповещение о саботаже: ${e.message}`);
    }
  }

  function track(job) {
    pending.add(job);
    job.finally(() => pending.delete(job));
    return job;
  }

  // ── Событие камеры ──────────────────────────────────────────────────
  // Возвращает причину: 'started' | 'tamper' | 'disabled' | 'inactive' | 'ignored' | 'unknown-camera' | 'cooldown' | 'busy'
  async function handleEvent(cameraId, event = {}) {
    if (!config?.token) return 'disabled';
    stats.events++;
    stats.lastEventAt = now();
    logger.logDevMessage(`${TAG} - ${cameraId}: событие ${event.type || '—'} / ${event.state || '—'}`);

    // Камера шлёт и «конец события» (inactive) — реагируем только на начало
    if (event.state && String(event.state).toLowerCase() !== 'active') return 'inactive';

    const type = String(event.type || '').toLowerCase();
    // Саботаж проверяется первым: со значением CAMERA_EVENT_TYPES=* он не должен запускать запись клипа
    let kind = null;
    if (config.tamperTypes.includes(type)) kind = 'tamper';
    else if (config.eventTypes.includes('*') || config.eventTypes.includes(type)) kind = 'motion';
    if (!kind) {
      stats.ignored++;
      return 'ignored';
    }

    const camera = loadCameraList().cameras.find((c) => c.id === cameraId);
    if (!camera) {
      logger.logErrorMessage(`${TAG} - событие для неизвестной камеры «${String(cameraId).slice(0, 32)}»`);
      return 'unknown-camera';
    }
    const t = now();

    if (kind === 'tamper') {
      if (t - (lastTamper.get(camera.id) || 0) < config.tamperCooldownSec * 1000) return 'cooldown';
      lastTamper.set(camera.id, t);
      stats.tamperAlerts++;
      track(processTamper(camera, type, t));
      return 'tamper';
    }

    if (busy.has(camera.id) || t - (lastStart.get(camera.id) || 0) < config.cooldownSec * 1000) return 'cooldown';
    if (busy.size >= config.maxParallel) return 'busy';

    busy.add(camera.id);
    lastStart.set(camera.id, t);
    stats.started++;
    track(processClip(camera, t).finally(() => busy.delete(camera.id)));
    return 'started';
  }

  const whenIdle = () => Promise.all([...pending]);

  async function stop() {
    clearInterval(sweepTimer);
    sweepTimer = null;
    for (const child of running) {
      try { child.kill('SIGTERM'); } catch { /* уже завершён */ }
    }
    await Promise.race([whenIdle(), new Promise((r) => setTimeout(r, 3000).unref?.())]);
  }

  const getStats = () => ({ enabled: Boolean(config?.token), active: [...busy], ...stats });

  return { init, stop, checkToken, handleEvent, whenIdle, getStats, buildArgs, sweepKept };
}

// Тело события читаем сами: камера может прислать multipart с большими картинками,
// а нужны только первые байты. Остальное принимаем и отбрасываем, чтобы камера получила ответ.
function readHead(req, max = HEAD_BYTES) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      if (size < max) {
        chunks.push(c);
        size += c.length;
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.concat(chunks)));
  });
}

// POST /camera-events/:token/:cameraId. Подключать ДО express.json(): тело читает сам маршрут.
function createCameraEventsRouter(service) {
  const router = express.Router();
  router.post('/:token/:cameraId', async (req, res) => {
    if (!service.checkToken(req.params.token)) {
      req.resume();
      logger.logDevMessage(`${TAG} - отклонён запрос с неверным токеном (${req.ip})`);
      return res.sendStatus(404);
    }
    const head = await readHead(req);
    res.sendStatus(200); // камера не ждёт запись клипа
    service.handleEvent(req.params.cameraId, parseCameraEvent(head))
      .catch((e) => logger.logErrorMessage(`${TAG} - handleEvent: ${e.message}`));
  });
  return router;
}

const defaultService = createMotionClipService();

module.exports = defaultService;
module.exports.router = () => createCameraEventsRouter(defaultService);
module.exports.createMotionClipService = createMotionClipService;
module.exports.createCameraEventsRouter = createCameraEventsRouter;
module.exports.parseCameraEvent = parseCameraEvent;
module.exports.loadClipConfig = loadClipConfig;