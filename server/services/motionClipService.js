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
//    Что именно отправлять, решают настройки камеры объекта (services/cameraAlertStore.js, docs/camera-alerts.md):
//    текст (в приложение и/или Telegram), последний кадр, видео; условия — режимы работы, время суток, периоды.
//    Ни одного действия для объектов камеры — ffmpeg не запускается (решение «off»).
//    Видео по запросу (Telegram, /info → Камеры → 🎬): recordOnDemand — клип только в чат запроса, без паузы камеры.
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
//   CLIP_RTSP_TIMEOUT_SEC       — камера не отвечает столько секунд — ffmpeg прекращает попытку (по умолчанию 10, 0 — выкл.).
//                                 Опция ffmpeg выбирается по версии: 4.x — -stimeout, 5+ — -timeout
//   CLIP_UPLOAD_MIN_KBIT        — худшая ожидаемая скорость отдачи в интернет, кбит/с (по умолчанию 500): от неё и
//                                 размера клипа считается предел загрузки в Telegram — 120 с + размер / скорость
//   CLIP_INPUT_ARGS             — доп. опции ffmpeg перед -i только для клипов (не для просмотра), например
//                                 «-use_wallclock_as_timestamps 1» или «-fflags +genpts», если клип короче CLIP_SECONDS
//                                 (скачки меток времени RTSP при -c:v copy; часто — часы камеры на 1970 году)
//
// После записи фактическая длина клипа читается ffprobe (рядом с FFMPEG_PATH): строка dev_video
// «длительность N с из CLIP_SECONDS»; короче или длиннее больше чем на 30 % — предупреждение уровня info.
//
// Клип сначала сохраняется на диск (CLIP_KEEP_DIR), затем отправляется прямо из файла — в память целиком не читается.
// Камера не отдала видео (RTSP недоступен, завис, пустой файл) — подписчикам уходит текстовое оповещение
// «Движение, видео получить не удалось» и последний кадр камеры, если он свежий.
//
// Отладка: LOG_LEVEL=dev_video — в лог идут только строки [VIDEO] этого сервиса по этапам:
// приём → решение → ffmpeg (запуск/завершение) → клип (размер) → получатели → Telegram (по чатам) →
// хранилище → итог. У каждого события свой номер <камера>#<n>, по нему строки одного события
// находятся grep'ом: journalctl -u server-myhome | grep 'cam01#12'.
'use strict';

const { spawn: nodeSpawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const express = require('express');
const logger = require('./logger.js');
logger.initLogging();
const { loadVideoConfig, loadCameras } = require('./videoConfig.js');
const { maskUrl } = require('./videoStreamService.js');
const { isMonitored, modesMatch } = require('./notificationRules.js');
const { withDefaults } = require('./cameraAlertStore.js');

const TAG = '[motionClipService]';
const HEAD_BYTES = 64 * 1024;       // событие — в начале тела; картинку из multipart читать не нужно
const TELEGRAM_LIMIT_MB = 49;       // Bot API: файл до 50 МБ
const KILL_GRACE_MS = 30000;        // запас на подключение к RTSP сверх длины клипа
const UPLOAD_BASE_MS = 120000;      // к расчётному времени загрузки клипа в Telegram (запас на медленный канал)
const FRAME_MAX_AGE_MS = 120000;    // кадр для оповещения без видео не старше

const mb = (bytes) => `${(bytes / 1048576).toFixed(2)} МБ`;
const vlog = (id, msg) => logger.logVideoMessage(`${TAG} ${id}: ${msg}`);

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
    rtspTimeoutSec: int(env.CLIP_RTSP_TIMEOUT_SEC, 10, 0, 120),
    uploadMinKbit: int(env.CLIP_UPLOAD_MIN_KBIT, 500, 64),
    inputArgs: String(env.CLIP_INPUT_ARGS || '').trim(),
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

// Старший номер версии из `ffmpeg -version`: «4.4.2-0ubuntu…» → 4, «n6.1» → 6.
// Сборки из git («N-112345-g…», «2024-01-01-git-…») — новые, считаем 99. Не понятно — null.
function parseFfmpegMajor(text) {
  const head = String(text || '').split('\n')[0];
  const m = head.match(/version\s+n?(\d+)\./);
  if (m) return Number(m[1]);
  if (/version\s+(N-|\d{4}-\d{2}-\d{2})/.test(head)) return 99;
  return null;
}

function defaultFfmpegVersion(bin) {
  return new Promise((resolve) => {
    execFile(bin, ['-hide_banner', '-version'], { timeout: 10000 }, (e, stdout) => resolve(e ? null : parseFfmpegMajor(stdout)));
  });
}

// ffprobe ищется рядом с ffmpeg: /usr/bin/ffmpeg → /usr/bin/ffprobe, ffmpeg → ffprobe (из PATH)
function ffprobePath(ffmpegBin) {
  const bin = String(ffmpegBin || 'ffmpeg');
  const dir = path.dirname(bin);
  const name = path.basename(bin).replace(/ffmpeg/i, 'ffprobe');
  return dir === '.' && !bin.startsWith('.') ? name : path.join(dir, name);
}

// Длительность файла, с; не удалось — ошибка с причиной
function defaultProbeDuration(bin, file) {
  return new Promise((resolve, reject) => {
    execFile(bin, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { timeout: 10000 },
      (e, stdout, stderr) => {
        if (e) return reject(new Error(e.code === 'ENOENT' ? `${bin} не найден` : String(stderr || e.message).trim().slice(0, 200)));
        const n = parseFloat(stdout);
        return Number.isFinite(n) ? resolve(n) : reject(new Error(`непонятный ответ «${String(stdout).trim().slice(0, 50)}»`));
      });
  });
}

const CLIP_LENGTH_TOLERANCE = 0.3; // расхождение длины клипа с CLIP_SECONDS, после которого — предупреждение

// Объекты (dID) камеры. '*' — все объекты, у которых есть пользователи с доступом к камере
async function defaultGetDIDs(camera) {
  const dIDs = (camera.dIDs || [camera.dID]).filter(Boolean);
  if (!dIDs.includes('*')) return dIDs;
  const data = await require('./userStore.js').loadUsers();
  return [...new Set((data?.users || [])
    .filter((u) => !u.disabled && u.dID && u.permissionLevel >= camera.minLevel)
    .map((u) => u.dID))];
}

let alertStore = null;
function defaultGetAlertSettings(dID, cameraId) {
  alertStore = alertStore || require('./cameraAlertStore.js').createCameraAlertStore();
  return alertStore.get(dID, cameraId);
}

const defaultGetModes = async (dID) => (await require('./modeStore.js').createModeStore().get(dID)).active;

// Текст в приложение (WebSocket, журнал сообщений); в Telegram — отдельно, по настройкам камеры
const defaultNotifyWeb = (msg) => require('./notifyService.js').dispatch(msg, { source: 'camera', telegram: false });

const withWeb = (channel) => channel === 'web' || channel === 'both';
const withTelegram = (channel) => channel === 'telegram' || channel === 'both';

// Последний кадр камеры из videoHub (для оповещения без видео)
function defaultGetFrame(camera) {
  const dIDs = camera.dIDs || [camera.dID];
  return require('./videoHub.js').getFrameFor(dIDs.includes('*') ? '*' : dIDs[0], camera.id);
}

// Предел загрузки клипа в Telegram: база + время при худшей скорости канала
function uploadTimeoutMs(size, minKbit) {
  return UPLOAD_BASE_MS + Math.ceil((size * 8) / (minKbit * 1000) * 1000);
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
  getDIDs = defaultGetDIDs,
  getAlertSettings = defaultGetAlertSettings,
  getModes = defaultGetModes,
  notifyWeb = defaultNotifyWeb,
  getFrame = defaultGetFrame,
  ffmpegVersion = defaultFfmpegVersion,
  probeDuration = defaultProbeDuration,
  openFile = (file) => fs.openAsBlob(file, { type: 'video/mp4' }),
  now = Date.now,
} = {}) {
  let config = null;
  const lastStart = new Map();   // cameraId -> время последнего запуска записи клипа
  const lastTamper = new Map();  // cameraId -> время последнего оповещения о саботаже
  const busy = new Set();        // cameraId, у которых запись или отправка клипа ещё идёт
  const running = new Set();     // активные процессы ffmpeg (для stop)
  const pending = new Set();     // активные задачи (для whenIdle)
  let sweepTimer = null;
  let seq = 0;                   // номер события для строк [VIDEO]
  const versions = new Map();    // путь ffmpeg -> Promise<старший номер версии | null>
  // Камера повторяет событие раз в 0,5–1 с, пока есть движение. В паузу камеры в журнал идёт только первое
  // повторное событие; остальные считаются и выводятся одной строкой, когда пауза кончилась или запустилось новое.
  const quiet = new Map();       // cameraId -> { skipped, timer }
  const stats = {
    clipsKept: 0, clipsExpired: 0,
    events: 0, ignored: 0, started: 0, clipsSent: 0, clipsFailed: 0,
    tamperAlerts: 0, tamperSent: 0, noVideoAlerts: 0, lastEventAt: null,
    switchedOff: 0, textSent: 0, webSent: 0, photosSent: 0, cooldown: 0,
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
  // Опция таймаута RTSP зависит от версии: в 4.x «-timeout» у RTSP включает режим сервера (ждать входящего
  // соединения), поэтому там нужна «-stimeout»; в 5+ «-stimeout» убрана, а «-timeout» — таймаут сокета.
  function rtspTimeoutArgs(major, extra) {
    if (!config.rtspTimeoutSec || !major || /timeout/.test(extra || '')) return [];
    return [major >= 5 ? '-timeout' : '-stimeout', String(config.rtspTimeoutSec * 1000000)];
  }

  function buildArgs(camera, file, major = null) {
    const video = loadVideo();
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    const isTest = camera.source === 'test';
    if (isTest) {
      const t = camera.test || {};
      args.push('-re', '-f', 'lavfi', '-i', `testsrc2=size=${t.size || '1280x720'}:rate=${t.rate || 10}`);
    } else {
      if (video.ffmpegExtraArgs) args.push(...video.ffmpegExtraArgs.split(/\s+/).filter(Boolean));
      if (config.inputArgs) args.push(...config.inputArgs.split(/\s+/).filter(Boolean));
      args.push(...rtspTimeoutArgs(major, `${video.ffmpegExtraArgs || ''} ${config.inputArgs || ''}`));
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

  function ffmpegMajor(bin) {
    if (!versions.has(bin)) versions.set(bin, ffmpegVersion(bin).catch(() => null));
    return versions.get(bin);
  }

  async function record(camera, file, id = camera.id) {
    const bin = loadVideo().ffmpegPath || 'ffmpeg';
    const major = camera.source === 'test' ? null : await ffmpegMajor(bin);
    const { args } = buildArgs(camera, file, major);
    if (camera.source !== 'test' && config.rtspTimeoutSec && !major) {
      vlog(id, 'версия ffmpeg не определена — таймаут RTSP не задан, остаётся только общий предел');
    }
    vlog(id, `запрос видео: ${bin} ${args.map(maskUrl).join(' ')}`);
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (e) {
        return reject(e);
      }
      running.add(child);
      vlog(id, `ffmpeg запущен, pid ${child.pid ?? '?'}, ждём ${config.seconds} с (+${KILL_GRACE_MS / 1000} с запас)`);
      let errText = '';
      let timedOut = false;
      child.stderr.on('data', (d) => { errText = (errText + d).slice(-2000); });
      child.stderr.on('error', () => {});
      const killer = setTimeout(() => {
        vlog(id, `ffmpeg не завершился за ${config.seconds + KILL_GRACE_MS / 1000} с — принудительная остановка (камера недоступна или поток завис)`);
        timedOut = true;
        try { child.kill('SIGKILL'); } catch { /* уже завершён */ }
      }, config.seconds * 1000 + KILL_GRACE_MS);
      child.on('error', (e) => {
        clearTimeout(killer);
        running.delete(child);
        reject(e.code === 'ENOENT' ? new Error('ffmpeg не найден (FFMPEG_PATH)') : e);
      });
      child.on('close', (code, signal) => {
        clearTimeout(killer);
        running.delete(child);
        if (code === 0) return resolve();
        vlog(id, `ffmpeg завершился с ошибкой code=${code} signal=${signal || 'none'}`);
        if (timedOut) {
          return reject(Object.assign(new Error(`ffmpeg: нет видео за ${config.seconds + KILL_GRACE_MS / 1000} с (камера не отвечает), остановлен`),
            { userReason: 'камера не отвечает' }));
        }
        reject(new Error(`ffmpeg code=${code} signal=${signal || 'none'}: ${maskUrl(errText).trim()}`));
      });
    });
  }

  // Фактическая длина клипа: при -c:v copy скачки меток времени RTSP (часы камеры на 1970 году, первый кадр
  // не ключевой) дают клип короче CLIP_SECONDS, хотя ffmpeg писал всё время. Только журнал — отправке не мешает.
  let probeMissing = false;
  async function checkLength(camera, file, id) {
    const bin = ffprobePath(loadVideo().ffmpegPath || 'ffmpeg');
    let sec;
    try {
      sec = await probeDuration(bin, file);
    } catch (e) {
      if (!probeMissing) vlog(id, `длительность клипа не определена: ${e.message}`);
      probeMissing = /не найден/.test(e.message);
      return null;
    }
    vlog(id, `длительность ${sec.toFixed(1)} с из CLIP_SECONDS=${config.seconds}`);
    if (Math.abs(sec - config.seconds) > config.seconds * CLIP_LENGTH_TOLERANCE) {
      logger.logInfoMessage(
        `${TAG} - ${camera.id}: клип ${sec.toFixed(1)} с вместо ${config.seconds} с — проверьте часы камеры (NTP) ` +
        'и попробуйте CLIP_INPUT_ARGS="-use_wallclock_as_timestamps 1" или "-fflags +genpts" (docs/camera-setup.md)'
      );
    }
    return sec;
  }

  // ── Отправка клипа ──────────────────────────────────────────────────
  async function send(camera, file, eventTime, size, id, users, { onDemand = false } = {}) {
    const telegram = getTelegram();
    if (!telegram) {
      vlog(id, 'Telegram: бот не запущен (TELEGRAM_TOKEN?) — отправки не будет');
      logger.logErrorMessage(`${TAG} - ${camera.id}: Telegram не запущен, клип не отправлен`);
      return 0;
    }
    if (!users.length) {
      logger.logInfoMessage(`${TAG} - ${camera.id}: нет подписчиков, клип не отправлен`);
      return 0;
    }

    if (size > config.maxMb * 1048576) {
      vlog(id, `клип ${mb(size)} больше лимита Telegram ${config.maxMb} МБ — вместо видео текстовое предупреждение`);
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
    const caption = onDemand
      ? `🎬 <b>${escapeHtml(camera.title)}</b> · видео по запросу\n🕒 ${escapeHtml(when)} · <i>${escapeHtml(camera.dID)}</i>`
      : `🚨 <b>Движение: ${escapeHtml(camera.title)}</b>\n🕒 ${escapeHtml(when)} · <i>${escapeHtml(camera.dID)}</i>`;
    const video = await openFile(file); // читается с диска при отправке, не целиком в память
    const timeoutMs = uploadTimeoutMs(size, config.uploadMinKbit);
    vlog(id, `Telegram: отправка ${mb(size)} из ${file} в ${users.length} чат(ов), предел ${Math.round(timeoutMs / 1000)} с на чат`);
    const started = now();
    const sent = await telegram.sendVideoToUsers(users, video, { caption, filename: `${camera.id}.mp4`, tag: `${TAG} ${id}`, timeoutMs });
    vlog(id, `Telegram: доставлено ${sent} из ${users.length} за ${now() - started} мс`);
    return sent;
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

  // Движение есть, а видео нет: текст со звуком и последний кадр камеры, если он свежий
  // withFrame — кому приложить кадр (тем, кто уже получил кадр по настройке «скриншот», второй не нужен)
  async function sendNoVideo(camera, eventTime, reason, id, users, withFrame = users) {
    try {
      const telegram = getTelegram();
      if (!telegram || !users.length) return;
      const when = new Date(eventTime).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
      const sent = await telegram.sendToUsers(users, {
        name: camera.dID,
        payload: {
          title: `Движение: ${camera.title}`,
          message: `Видео получить не удалось: ${reason}. ${when}`,
          severity: 'alarm',
        },
      });
      let frame = null;
      try { frame = getFrame(camera); } catch { /* нет videoHub */ }
      const fresh = frame?.jpeg && now() - frame.timestamp <= FRAME_MAX_AGE_MS;
      if (fresh && withFrame.length && telegram.sendPhotosToUsers) {
        const age = Math.round((now() - frame.timestamp) / 1000);
        await telegram.sendPhotosToUsers(withFrame, [{ jpeg: frame.jpeg, caption: `${camera.title}: последний кадр (${age} с назад)` }]);
      }
      stats.noVideoAlerts++;
      vlog(id, `оповещение без видео: доставлено ${sent} из ${users.length}, кадр ${fresh ? 'приложен' : 'нет свежего'}`);
    } catch (e) {
      logger.logErrorMessage(`${TAG} - ${camera.id}: оповещение без видео: ${e.message}`);
    }
  }

  // Порядок: запись во временный файл → проверка → хранилище → отправка из файла хранилища.
  // Без CLIP_KEEP_DIR отправка идёт из временного файла, затем он удаляется.
  async function processClip(camera, eventTime, id, users, withFrame = users) {
    const file = path.join(config.tmpDir, `${camera.id}-${eventTime}-${crypto.randomBytes(3).toString('hex')}.mp4`);
    let sent = 0;
    let failed = false;
    try {
      let size;
      try {
        const t0 = now();
        await record(camera, file, id);
        size = (await fsp.stat(file)).size;
        vlog(id, `видео получено: ${mb(size)} за ${now() - t0} мс, ${file}`);
        // ffmpeg иногда завершается с кодом 0, не записав ни кадра (поток без видео, обрыв RTSP)
        if (size === 0) throw Object.assign(new Error('ffmpeg создал пустой файл'), { userReason: 'камера не отдала ни одного кадра' });
      } catch (e) {
        e.noVideo = true;
        throw e;
      }
      await checkLength(camera, file, id);

      let clip = file;
      if (config.keepDir) {
        try {
          clip = await keepClip(camera, file, eventTime);
          vlog(id, `сохранено на диск: ${clip}`);
        } catch (e) {
          logger.logErrorMessage(`${TAG} - ${camera.id}: сохранение клипа: ${e.message}`);
          vlog(id, `сохранить не удалось (${e.message}) — отправка из временного файла`);
        }
      } else {
        vlog(id, 'на диск не сохраняется (CLIP_KEEP_DIR не задан)');
      }

      sent = await send(camera, clip, eventTime, size, id, users);
      stats.clipsSent += sent;
      logger.logInfoMessage(`${TAG} - ${camera.id}: клип отправлен, чатов ${sent}`);
    } catch (e) {
      failed = true;
      stats.clipsFailed++;
      vlog(id, `ошибка: ${e.message}`);
      logger.logErrorMessage(`${TAG} - ${camera.id}: ${e.message}`);
      if (e.noVideo) await sendNoVideo(camera, eventTime, e.userReason || 'камера не отвечает или недоступна', id, users, withFrame);
    } finally {
      await fsp.unlink(file).catch(() => {}); // временный файл не остаётся ни при каких исходах (после rename его уже нет)
      vlog(id, `итог: ${failed ? 'ошибка' : `чатов ${sent}`}, всего ${now() - eventTime} мс`);
    }
  }

  // ── Видео по запросу (кнопка 🎬 в Telegram-боте, /info → Камеры) ──────
  // Клип CLIP_SECONDS из той же камеры — только в чат, который попросил. Паузу и «занятость» камеры для
  // событий движения не трогает: оповещение о движении в это время всё равно уйдёт. Один запрос на камеру
  // за раз; общий предел ffmpeg — CLIP_MAX_PARALLEL. В хранилище клипов не сохраняется.
  const onDemand = new Set();   // cameraId, для которых идёт запись по запросу

  // → { ok: true, seconds } сразу (клип придёт позже) | { ok: false, reason }
  function recordOnDemand(cameraId, users) {
    if (!config) return { ok: false, reason: 'видео на сервере выключено' };
    const camera = loadCameraList().cameras.find((c) => c.id === cameraId);
    if (!camera) return { ok: false, reason: 'камеры нет в cameras.json' };
    if (onDemand.has(camera.id)) return { ok: false, reason: 'видео с этой камеры уже записывается — пришлю, как будет готово' };
    if (running.size >= config.maxParallel) return { ok: false, reason: 'сервер сейчас записывает другие клипы — попробуйте через минуту' };
    try {
      fs.mkdirSync(config.tmpDir, { recursive: true });
    } catch (e) {
      return { ok: false, reason: `каталог клипов: ${e.message}` };
    }
    const t = now();
    const id = `${camera.id}#${++seq}`;
    vlog(id, `видео по запросу из Telegram: ${users.map((u) => u.username).join(', ')}`);
    onDemand.add(camera.id);
    track((async () => {
      const file = path.join(config.tmpDir, `${camera.id}-req-${t}-${crypto.randomBytes(3).toString('hex')}.mp4`);
      try {
        await record(camera, file, id);
        const size = (await fsp.stat(file)).size;
        if (!size) throw new Error('камера не отдала ни одного кадра');
        await checkLength(camera, file, id);
        const sent = await send(camera, file, t, size, id, users, { onDemand: true });
        vlog(id, `итог: видео по запросу, чатов ${sent}, всего ${now() - t} мс`);
      } catch (e) {
        vlog(id, `видео по запросу: ошибка: ${e.message}`);
        logger.logErrorMessage(`${TAG} - ${camera.id}: видео по запросу: ${e.message}`);
        await getTelegram()?.sendToUsers(users, {
          name: camera.dID,
          payload: { title: `🎬 ${camera.title}`, message: `Видео получить не удалось: ${e.userReason || 'камера не отвечает или недоступна'}.`, severity: 'warning' },
        }).catch(() => {});
      } finally {
        onDemand.delete(camera.id);
        await fsp.unlink(file).catch(() => {});
      }
    })());
    return { ok: true, seconds: config.seconds };
  }

  // ── Оповещение о саботаже (текст, без видео) ────────────────────────
  // Видео здесь бесполезно: объектив закрыт или камера сбита в сторону
  async function processTamper(camera, type, eventTime, id = camera.id) {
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
      vlog(id, `саботаж: Telegram доставлено ${sent} из ${users.length}`);
      logger.logInfoMessage(`${TAG} - ${camera.id}: оповещение о саботаже (${type}) отправлено, чатов ${sent}`);
    } catch (e) {
      logger.logErrorMessage(`${TAG} - ${camera.id}: оповещение о саботаже: ${e.message}`);
    }
  }

  // ── Настройки камеры: что делать при движении ──────────────────────
  // Map dID → настройки, для объектов, где хоть что-то включено и условия (время, период, режимы) выполнены
  async function planMotion(camera, t, id) {
    const plan = new Map();
    let dIDs = [];
    try {
      dIDs = await getDIDs(camera);
    } catch (e) {
      logger.logErrorMessage(`${TAG} - ${camera.id}: объекты камеры: ${e.message}`);
    }
    for (const dID of dIDs) {
      let s;
      try {
        s = withDefaults(await getAlertSettings(dID, camera.id));
      } catch (e) {
        // Настройки не прочитались — поведение по умолчанию (видео), а не тишина
        logger.logErrorMessage(`${TAG} - ${camera.id}/${dID}: настройки камеры: ${e.message} — по умолчанию`);
        s = withDefaults();
      }
      if (!s.notify && !s.photo && !s.video) {
        vlog(id, `${dID}: всё выключено в настройках камеры`);
        continue;
      }
      if (!isMonitored(s, t)) {
        vlog(id, `${dID}: вне времени или периода из настроек камеры`);
        continue;
      }
      if (s.modes.length) {
        let active = [];
        try { active = (await getModes(dID)) || []; } catch (e) {
          logger.logErrorMessage(`${TAG} - ${camera.id}/${dID}: режимы: ${e.message}`);
        }
        if (!modesMatch(s, active)) {
          vlog(id, `${dID}: режимы [${s.modes.join(', ')}] не включены (сейчас [${active.join(', ')}])`);
          continue;
        }
      }
      vlog(id, `${dID}: ${[s.notify && `текст (${s.channel})`, s.photo && 'кадр', s.video && 'видео'].filter(Boolean).join(', ')}`);
      plan.set(dID, s);
    }
    return plan;
  }

  // Текст и кадр — сразу, видео — после записи клипа
  async function processMotion(camera, t, plan, id) {
    const when = new Date(t).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
    const title = `Движение: ${camera.title}`;
    const telegram = getTelegram();
    let users = [];
    if (telegram) {
      try {
        users = await getUsers(camera);
      } catch (e) {
        logger.logErrorMessage(`${TAG} - ${camera.id}: получатели: ${e.message}`);
      }
    } else {
      vlog(id, 'Telegram: бот не запущен (TELEGRAM_TOKEN?) — в Telegram ничего не уйдёт');
    }
    const pick = (want) => users.filter((u) => plan.has(u.dID) && want(plan.get(u.dID)));
    const videoUsers = pick((s) => s.video);
    const photoUsers = pick((s) => s.photo);
    vlog(id, `получатели Telegram: ${users.length ? users.map((u) => `${u.username}(${u.dID})`).join(', ') : 'нет'} ` +
      `(чат привязан, оповещения включены, уровень ≥ ${camera.minLevel})`);

    // 1. Текст
    for (const [dID, s] of plan) {
      if (!s.notify) continue;
      if (withWeb(s.channel)) {
        try {
          const r = await notifyWeb({
            type: 'message', request: 'notify', name: dID,
            payload: { level: camera.minLevel || 1, severity: 'alarm', title, message: `${s.message || 'Камера заметила движение.'} ${when}` },
          });
          stats.webSent += r?.recipients?.ws || 0;
          vlog(id, `${dID}: приложение — сессий ${r?.recipients?.ws ?? 0}`);
        } catch (e) {
          logger.logErrorMessage(`${TAG} - ${camera.id}/${dID}: уведомление в приложение: ${e.message}`);
        }
      }
      const tgUsers = withTelegram(s.channel) ? users.filter((u) => u.dID === dID) : [];
      if (tgUsers.length) {
        try {
          const sent = await telegram.sendToUsers(tgUsers, { name: dID, payload: { title, message: s.message ? `${s.message}\n${when}` : when, severity: 'alarm' } });
          stats.textSent += sent;
          vlog(id, `${dID}: Telegram текст — доставлено ${sent} из ${tgUsers.length}`);
        } catch (e) {
          logger.logErrorMessage(`${TAG} - ${camera.id}/${dID}: текст в Telegram: ${e.message}`);
        }
      }
    }

    // 2. Кадр
    let framed = [];
    if (photoUsers.length && telegram?.sendPhotosToUsers) {
      let frame = null;
      try { frame = getFrame(camera); } catch { /* нет videoHub */ }
      if (frame?.jpeg && now() - frame.timestamp <= FRAME_MAX_AGE_MS) {
        try {
          const sent = await telegram.sendPhotosToUsers(photoUsers, [{ jpeg: frame.jpeg, caption: `📷 ${camera.title}: движение, ${when}` }]);
          stats.photosSent += sent;
          framed = photoUsers;
          vlog(id, `Telegram кадр — доставлено ${sent} из ${photoUsers.length}`);
        } catch (e) {
          logger.logErrorMessage(`${TAG} - ${camera.id}: кадр в Telegram: ${e.message}`);
        }
      } else {
        vlog(id, 'кадр не отправлен — нет свежего кадра камеры');
      }
    }

    // 3. Видео
    if ([...plan.values()].some((s) => s.video)) {
      await processClip(camera, t, id, videoUsers, videoUsers.filter((u) => !framed.includes(u)));
    }
  }

  // Задача стартует после строки «решение» (decide асинхронный — микрозадачи не хватает)
  const nextTick = () => new Promise((r) => setImmediate(r));

  function track(job) {
    pending.add(job);
    job.finally(() => pending.delete(job));
    return job;
  }

  // ── Повторные события в паузе ───────────────────────────────────────
  const cameraCooling = (cameraId) => busy.has(cameraId) ||
    now() - (lastStart.get(cameraId) ?? -Infinity) < config.cooldownSec * 1000;

  // Повтор движения в паузе, о которой в журнале уже есть строка: такое событие только считается
  function isRepeat(cameraId, event = {}) {
    if (!config?.token || !quiet.has(String(cameraId))) return false;
    if (event.state && String(event.state).toLowerCase() !== 'active') return false;
    const type = String(event.type || '').toLowerCase();
    if (config.tamperTypes.includes(type)) return false;
    if (!(config.eventTypes.includes('*') || config.eventTypes.includes(type))) return false;
    return cameraCooling(String(cameraId));
  }

  function flushQuiet(cameraId) {
    const q = quiet.get(cameraId);
    if (!q) return;
    clearTimeout(q.timer);
    quiet.delete(cameraId);
    if (q.skipped) vlog(cameraId.slice(0, 32), `пропущено ${q.skipped} повторных событий за паузу`);
  }

  // Пауза кончилась, а новых событий нет — итоговая строка всё равно появится
  function scheduleFlush(cameraId) {
    const q = quiet.get(cameraId);
    if (!q) return;
    const left = config.cooldownSec * 1000 - (now() - (lastStart.get(cameraId) ?? -Infinity));
    q.timer = setTimeout(() => {
      if (cameraCooling(cameraId)) scheduleFlush(cameraId); // клип ещё пишется или отправляется
      else flushQuiet(cameraId);
    }, Math.max(left, 1000));
    q.timer.unref?.();
  }

  // ── Событие камеры ──────────────────────────────────────────────────
  // Возвращает причину: 'started' | 'tamper' | 'off' | 'disabled' | 'inactive' | 'ignored' | 'unknown-camera' | 'cooldown' | 'busy'
  async function handleEvent(cameraId, event = {}) {
    if (!config?.token) return 'disabled';
    const key = String(cameraId);
    if (isRepeat(key, event)) {
      stats.events++;
      stats.cooldown++;
      stats.lastEventAt = now();
      quiet.get(key).skipped++;
      return 'cooldown';
    }
    if (quiet.has(key) && !cameraCooling(key)) flushQuiet(key); // пауза кончилась — итог до строк нового события
    const id = `${key.slice(0, 32)}#${++seq}`;
    const result = await decide(cameraId, event, id);
    vlog(id, `решение: ${result}${REASONS[result] ? ` — ${REASONS[result]}` : ''}`);
    if (result === 'cooldown') {
      stats.cooldown++;
      const isTamper = config.tamperTypes.includes(String(event.type || '').toLowerCase());
      if (!isTamper && !quiet.has(key)) {
        quiet.set(key, { skipped: 0, timer: null });
        scheduleFlush(key);
        vlog(id, 'дальнейшие повторные события в эту паузу в журнал не пишутся — в конце будет итог');
      }
    }
    return result;
  }

  const REASONS = {
    started: 'оповещение о движении',
    off: 'в настройках камеры всё выключено или не подходят режим / время',
    tamper: 'текстовое оповещение о саботаже',
    inactive: 'конец события, не реагируем',
    ignored: 'тип не входит в CAMERA_EVENT_TYPES / CAMERA_TAMPER_TYPES',
    'unknown-camera': 'нет такой камеры в cameras.json',
    cooldown: 'клип этой камеры ещё пишется или не прошла пауза',
    busy: 'достигнут CLIP_MAX_PARALLEL',
  };

  async function decide(cameraId, event, id) {
    stats.events++;
    stats.lastEventAt = now();
    vlog(id, `событие ${event.type || '—'} / ${event.state || '—'}`);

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
      track(nextTick().then(() => processTamper(camera, type, t, id))); // после строки «решение»
      return 'tamper';
    }

    const cooling = () => {
      if (busy.has(camera.id)) return true;
      const left = config.cooldownSec * 1000 - (t - (lastStart.get(camera.id) || 0));
      if (left <= 0) return false;
      vlog(id, `пауза камеры: осталось ${Math.ceil(left / 1000)} с`);
      return true;
    };
    if (cooling()) return 'cooldown';

    // Настройки читаются до паузы: выключенная камера паузу не занимает
    const plan = await planMotion(camera, t, id);
    if (!plan.size) {
      stats.switchedOff++;
      return 'off';
    }
    if (cooling()) return 'cooldown'; // пока читались настройки, пришло другое событие этой камеры
    if (busy.size >= config.maxParallel) {
      // Видео не запишем — текст и кадр всё равно отправляются
      for (const [dID, s] of plan) plan.set(dID, { ...s, video: false });
      if (![...plan.values()].some((s) => s.notify || s.photo)) return 'busy';
      vlog(id, `достигнут CLIP_MAX_PARALLEL (${config.maxParallel}) — без видео`);
    }

    flushQuiet(camera.id); // итог прошлой паузы — до строк нового запуска
    busy.add(camera.id);
    lastStart.set(camera.id, t);
    stats.started++;
    track(nextTick().then(() => processMotion(camera, t, plan, id)).finally(() => busy.delete(camera.id))); // после строки «решение»
    return 'started';
  }

  const whenIdle = () => Promise.all([...pending]);

  async function stop() {
    clearInterval(sweepTimer);
    sweepTimer = null;
    for (const cameraId of [...quiet.keys()]) flushQuiet(cameraId);
    for (const child of running) {
      try { child.kill('SIGTERM'); } catch { /* уже завершён */ }
    }
    await Promise.race([whenIdle(), new Promise((r) => setTimeout(r, 3000).unref?.())]);
  }

  const getStats = () => ({ enabled: Boolean(config?.token), active: [...busy], ...stats });

  return { init, stop, checkToken, handleEvent, isRepeat, recordOnDemand, whenIdle, getStats, buildArgs, sweepKept };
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
    const done = () => resolve(Buffer.concat(chunks)); // повторный resolve ничего не делает
    req.on('end', done);
    req.on('error', done);
    req.on('close', done); // соединение оборвалось без 'end' — не висим
  });
}

// Токен в URL в журнал не попадает: первый сегмент пути после /camera-events — всегда «***»
function maskEventUrl(url) {
  const s = String(url || '').slice(0, 300);
  const base = s.startsWith('/camera-events') ? '/camera-events' : '';
  return base + s.slice(base.length).replace(/^\/[^/?#]+/, '/***');
}

// Ошибки настройки камеры (неверный токен, не тот путь или метод) пишутся уровнем error, чтобы их было видно
// без dev_video, но не чаще раза в минуту на IP и вид ошибки — чужой сканер журнал не забьёт.
const REJECT_LOG_MS = 60000;
const REJECT_LOG_MAX_KEYS = 1000;

function createRejectLog(now) {
  const last = new Map(); // «вид|ip» -> время последней строки
  return (kind, ip, text) => {
    const t = now();
    const key = `${kind}|${ip}`;
    if (t - (last.get(key) ?? -Infinity) < REJECT_LOG_MS) return false;
    if (last.size >= REJECT_LOG_MAX_KEYS) {
      for (const [k, v] of last) if (t - v >= REJECT_LOG_MS) last.delete(k);
      if (last.size >= REJECT_LOG_MAX_KEYS) last.clear();
    }
    last.set(key, t);
    logger.logErrorMessage(`${TAG} - ${text} (следующая такая строка с этого адреса — не раньше чем через минуту)`);
    return true;
  };
}

// POST /camera-events/:token/:cameraId. Подключать ДО express.json(): тело читает сам маршрут.
// Всё остальное под /camera-events (другой метод, лишний или пустой сегмент) — 404 и строка в журнале.
function createCameraEventsRouter(service, { now = Date.now } = {}) {
  const router = express.Router();
  const rejectLog = createRejectLog(now);
  const enabled = () => (typeof service.getStats === 'function' ? service.getStats().enabled !== false : true);

  router.post('/:token/:cameraId', async (req, res) => {
    if (!service.checkToken(req.params.token)) {
      req.resume();
      const cam = String(req.params.cameraId).slice(0, 32);
      if (enabled()) {
        rejectLog('token', req.ip, `отклонено событие с неверным токеном от ${req.ip} (камера «${cam}») — ` +
          'токен в URL сервера тревог камеры не совпадает с CAMERA_EVENT_TOKEN');
      } else {
        rejectLog('disabled', req.ip, `событие от ${req.ip} (камера «${cam}») отклонено: CAMERA_EVENT_TOKEN не задан, приём событий выключен`);
      }
      return res.sendStatus(404);
    }
    const head = await readHead(req);
    res.sendStatus(200); // камера не ждёт запись клипа
    const event = parseCameraEvent(head);
    if (service.isRepeat?.(req.params.cameraId, event)) { // повтор в паузе: только счётчик, без строк
      service.handleEvent(req.params.cameraId, event).catch((e) => logger.logErrorMessage(`${TAG} - handleEvent: ${e.message}`));
      return;
    }
    logger.logVideoMessage(
      `${TAG} - получено событие: камера «${String(req.params.cameraId).slice(0, 32)}» от ${req.ip}, ` +
      `${req.headers['content-type'] || 'без content-type'}, ${req.headers['content-length'] ?? head.length} байт → ` +
      `${event.type || 'тип не найден'} / ${event.state || '—'}`
    );
    if (!event.type && logger.logVideo()) {
      logger.logVideoMessage(`${TAG} - начало тела: ${JSON.stringify(head.subarray(0, 300).toString('latin1'))}`);
    }
    service.handleEvent(req.params.cameraId, event)
      .catch((e) => logger.logErrorMessage(`${TAG} - handleEvent: ${e.message}`));
  });

  router.use((req, res) => {
    req.resume();
    rejectLog('route', req.ip, `не распознан запрос камеры: ${req.method} ${maskEventUrl(req.originalUrl)} от ${req.ip} — ` +
      'ожидается POST /camera-events/<токен>/<камера>');
    res.sendStatus(404);
  });
  return router;
}

const defaultService = createMotionClipService();

module.exports = defaultService;
module.exports.router = () => createCameraEventsRouter(defaultService);
module.exports.createMotionClipService = createMotionClipService;
module.exports.createCameraEventsRouter = createCameraEventsRouter;
module.exports.maskEventUrl = maskEventUrl;
module.exports.parseCameraEvent = parseCameraEvent;
module.exports.loadClipConfig = loadClipConfig;
module.exports.parseFfmpegMajor = parseFfmpegMajor;
module.exports.ffprobePath = ffprobePath;
module.exports.uploadTimeoutMs = uploadTimeoutMs;