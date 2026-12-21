// services/authConfig.js
// Константы авторизации, таблица прав, проверка dID.
// conf.env загружает envLoader (единственное место; поиск в текущей папке, затем в папке сервера):
// любой модуль, который делает require('./authConfig') до чтения process.env, получает уже
// загруженные переменные.
'use strict';

const envState = require('./envLoader.js').loadEnv(); // единственная загрузка conf.env
const crypto = require('crypto');

// Переменные, которые задал терминал (export в ~/.zshrc и т. п.) поверх conf.env:
// dotenv такие не перезаписывает, и правка conf.env не действует. Только имена — значения могут быть секретами.
const ENV_OVERRIDES = (() => {
  try {
    if (!envState.file) return [];
    const parsed = require('dotenv').parse(require('fs').readFileSync(envState.file));
    return Object.keys(parsed).filter((k) => process.env[k] !== parsed[k]);
  } catch {
    return [];
  }
})();

const env = process.env;
const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};
const bool = (v, d) => (v === undefined ? d : String(v).toLowerCase() === 'true');

const isProd = env.LOG_LEVEL === 'production';
const OLD_DEFAULT_SECRET = 'default-poDDysecret-key';

// ── JWT-секрет: в production без нормального секрета сервер не стартует ──
function resolveJwtSecret() {
  const s = env.JWT_SECRET;
  if (s && s !== OLD_DEFAULT_SECRET) {
    if (s.length < 32) {
      if (isProd) throw new Error('[authConfig] JWT_SECRET должен быть не короче 32 символов');
      console.warn('[authConfig] ⚠️ JWT_SECRET короче 32 символов. Сгенерируйте: openssl rand -hex 32');
    }
    return s;
  }
  if (isProd) throw new Error('[authConfig] JWT_SECRET не задан (или равен старому значению по умолчанию)');
  console.warn('[authConfig] ⚠️ JWT_SECRET не задан — создан временный. Токены перестанут действовать после перезапуска.');
  return crypto.randomBytes(48).toString('hex');
}

// ── dID: используется в именах файлов, поэтому строго ограничиваем алфавит ──
const DID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const isValidDID = (v) => typeof v === 'string' && DID_RE.test(v);
function assertDID(v) {
  if (!isValidDID(v)) throw new Error('Недопустимый dID');
  return v;
}

// ── Таблица прав ────────────────────────────────────────────────────────
// Минимальный permissionLevel для каждого type → request.
// Уровни: 1 — просмотр/управление, 2 — настройки (расписания, уведомления),
//         3 — администратор (пользователи).
// Неизвестный request получает _default.
const REQUIRED_LEVEL = {
  get: {
    _default: 1,
    config: 1,
    statisticsConfig: 1, // статистика: что записывается и сохранённые графики — видят все
    statisticsQuery: 1,  // данные графика
    statisticsEvents: 1, // журнал событий
    statisticsInfo: 1,   // размер и серии
    schedules: 2,
    scenarios: 2,
    scenariosState: 2,
    regulators: 2,
    devices: 2,
    devicesScan: 3,
    devicesIr: 3,
    notification: 1,
    notificationStatus: 1,
    notificationSnapshot: 1,
    messages: 1,
    videoSnapshot: 1,
    videoCameras: 1,
    videoStatus: 3,
    modes: 1,          // режимы работы объекта — видят все
    cameraAlerts: 1,   // что делать при движении в кадре (видимые пользователю камеры)
    paramTitles: 1,    // свои названия параметров — нужны всем для плашек
    telegramMenu: 3,   // что видно в меню Telegram-бота — настройка администратора объекта
  },
  post: {
    _default: 1,
    setpoints: 1,
    system: 1,
    sensors: 1,
    wsConnect: 1,
    videoSubscribe: 1,
    modes: 2,          // переключение режимов (Все дома, Охрана, Эко, Норма)
    cameraAlerts: 2,   // настройки камеры при движении: уведомление, кадр, видео, условия
    paramTitles: 3,    // переименование параметра — для всех пользователей объекта, как правка устройств
    telegramMenu: 3,   // видимость комнат, параметров и камер в меню Telegram-бота
    addschedules: 2,
    delschedules: 2,
    updateschedules: 2,
    notification: 2,
    scenarios: 2,
    regulators: 3,     // регуляторы управляют отоплением и охлаждением — настраивает администратор объекта
    statisticsConfig: 2, // что записывать (параметры, регуляторы, события), сохранённые графики
    createUser: 3,
    linkUserToDataSource: 4, // перенос пользователя в другой объект — только администратор системы
    userConfigRequest: 3,
    userConfigEdit: 3,
    deleteUser: 3,
    resetUserPassword: 3,
    devicesEdit: 3,
    devicesScan: 3,
    devicesIr: 3,
  },
};

module.exports = {
  isProd,
  ENV_OVERRIDES,
  JWT_SECRET: resolveJwtSecret(),
  JWT_EXPIRES: env.JWT_EXPIRES || '7d',          // срок жизни токена
  JWT_ISSUER: env.JWT_ISSUER || 'myhome',

  BCRYPT_ROUNDS: int(env.AUTH_BCRYPT_ROUNDS, 10), // bcryptjs на Raspberry Pi: 10 — разумный максимум
  MIN_PASSWORD_LEN: int(env.AUTH_MIN_PASSWORD_LEN, 8),
  MAX_PASSWORD_LEN: 72,                           // лимит bcrypt

  // Уровни доступа: 1 — просмотр, 2 — управление, 3 — администратор своего объекта (dID),
  // 4 — администратор системы: любой объект (данные и пользователи), уровень 4 назначает только он
  ADMIN_LEVEL: 3,
  SUPER_LEVEL: 4,
  MAX_LEVEL: 4,

  LOGIN_MAX_ATTEMPTS: int(env.AUTH_LOGIN_MAX_ATTEMPTS, 5),
  LOGIN_IP_MAX_ATTEMPTS: int(env.AUTH_LOGIN_IP_MAX_ATTEMPTS, 20),
  LOGIN_WINDOW_MS: int(env.AUTH_LOGIN_WINDOW_MS, 15 * 60 * 1000),
  LOGIN_LOCK_MS: int(env.AUTH_LOGIN_LOCK_MS, 15 * 60 * 1000),

  // Сколько соединение Dashboard может оставаться без входа (после подключения,
  // logout или отзыва сессии), прежде чем сервер его закроет; 0 — не закрывать.
  // Сессию вошедшего пользователя этот таймаут не ограничивает.
  AUTH_TIMEOUT_MS: int(env.AUTH_TIMEOUT_MS, 60 * 1000),

  // true → без настроенных токенов NodeRED подключиться не сможет
  STRICT: bool(env.AUTH_STRICT, isProd),
  TRUST_PROXY: bool(env.TRUST_PROXY, false),

  DID_RE,
  isValidDID,
  assertDID,

  REQUIRED_LEVEL,
  DASH_ALLOWED_TYPES: ['auth', 'get', 'post'],        // что вообще принимаем от Vue
  PUBLIC_AUTH_REQUESTS: new Set(['login', 'resume']), // доступны без сессии
  SESSION_AUTH_REQUESTS: new Set([
    'logout', 'refresh', 'changePassword', 'resetOwnPassword',
    'profile', 'updateProfile', 'telegramLinkCode', 'telegramUnlink',
  ]),
  // post-запросы, которые нельзя пересылать другим клиентам (содержат пароли и данные учёток)
  NO_BROADCAST_POST: new Set([
    'createUser', 'linkUserToDataSource', 'userConfigRequest', 'userConfigEdit',
    'deleteUser', 'resetUserPassword', 'wsConnect', 'videoSubscribe',
    // Конфигурацию уведомлений и сценариев рассылают службы после записи (всем, включая автора;
    // сценарии — ещё и Node-RED)
    'notification', 'scenarios',
    // Регуляторы рассылает regulatorService (Vue объекта), выполняет сервер
    'regulators',
    // Настройки статистики рассылает statisticsService (Vue объекта)
    'statisticsConfig',
    // Режимы рассылает modeService (всем Vue объекта и Node-RED)
    'modes',
    // Настройки камер при движении рассылает cameraAlertService (каждой сессии — её камеры)
    'cameraAlerts',
    // Свои названия параметров рассылает paramTitleService
    'paramTitles',
    // Видимость меню Telegram рассылает telegramMenuService (окнам уровня 3+)
    'telegramMenu',
    // Правку устройств сервер сам передаёт Node-RED и ждёт ответа; описание рассылает deviceCatalog
    'devicesEdit',
    'devicesScan',
    'devicesIr',
  ]),
};
