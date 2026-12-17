// services/startupCheck.js
// Проверка настройки перед запуском сервера: conf.env, ключ и файл пользователей, права на каталоги,
// включённые без настройки службы. Для каждой проблемы — что случилось и какие команды выполнить.
//
// Вызывается первой строкой serverapp.js, до загрузки остальных модулей (они читают conf.env и создают файлы).
// run() сначала находит conf.env (envLoader: текущая папка, затем папка сервера) и переходит в его папку —
// запуск «node server/serverapp.js» из другого места работает; об этом пишется строка [startup].
// Критичные проблемы (сервер с ними работал бы неправильно или потерял данные) останавливают запуск
// с кодом EXIT_CONFIG = 78; в systemd он указан в RestartPreventExitStatus — без бесконечных перезапусков.
// Предупреждения пишутся в журнал, сервер запускается.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadEnv, dataDir, APP_DIR } = require('./envLoader.js');

const EXIT_CONFIG = 78; // EX_CONFIG из sysexits.h
const INSTALL = 'INSTALL.md в корне репозитория';

function readConf(file, fsImpl) {
  try {
    return { vars: require('dotenv').parse(fsImpl.readFileSync(file)), error: null };
  } catch (e) {
    return { vars: {}, error: e };
  }
}

function writable(dir, fsImpl) {
  try {
    fsImpl.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// Ближайший существующий каталог: data/ ещё нет — создавать его будет cwd
function existingDir(dir, fsImpl) {
  let d = dir;
  while (!fsImpl.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
  return d;
}

// Возвращает { fatal: [{ problem, fix: [строки] }], warn: [...] , info: [строки] }
function checkStartup({
  cwd = process.cwd(),
  appDir = APP_DIR,
  env = process.env,
  fsImpl = fs,
  user = (() => { try { return os.userInfo().username; } catch { return 'myhome'; } })(),
} = {}) {
  const fatal = [];
  const warn = [];
  const info = [];
  const confFile = path.join(cwd, 'conf.env');
  const sameDir = path.resolve(cwd) === path.resolve(appDir);

  // ── conf.env ─────────────────────────────────────────────────────────
  let conf = {};
  if (!fsImpl.existsSync(confFile)) {
    if (env.JWT_SECRET) {
      // Настройки переданы окружением (Docker, systemd Environment=) — conf.env не обязателен
      warn.push({
        problem: `Нет файла ${confFile}: настройки берутся только из переменных окружения.`,
        fix: ['Если это не задумано — создайте conf.env (см. ниже в INSTALL.md, раздел 6).'],
      });
    } else {
      const hasExample = fsImpl.existsSync(path.join(appDir, 'conf_example'));
      fatal.push({
        problem: `Нет файла настроек conf.env ни в ${cwd}, ни в папке сервера ${appDir}. ` +
          'Без него у сервера нет секрета входа (JWT_SECRET), первого пользователя и адресов служб.',
        fix: [
          ...(sameDir ? [] : [`cd ${appDir}`]),
          ...(hasExample
            ? ['cp conf_example conf.env && chmod 600 conf.env']
            : ['conf_example не найден — обновите код: git checkout -- conf_example', 'cp conf_example conf.env && chmod 600 conf.env']),
          'в conf.env задайте:',
          '  JWT_SECRET=<вывод openssl rand -hex 32>',
          '  DEFAULT_USER_NAME, DEFAULT_USER_PASSWORD (не короче 8 символов), DEFAULT_USER_DID — первый пользователь',
          '  NODERED_ENABLED / MODBUS_ENABLED / VIDEO_ENABLED / TELEGRAM_ENABLED — что есть на объекте',
          `подробно — ${INSTALL}, раздел 6`,
        ],
      });
    }
  } else {
    const r = readConf(confFile, fsImpl);
    if (r.error) {
      fatal.push({
        problem: `conf.env не читается: ${r.error.code || r.error.message}.`,
        fix: r.error.code === 'EACCES'
          ? [`sudo chown ${user}: ${confFile} && sudo chmod 600 ${confFile}`, `(сервер запущен от пользователя ${user})`]
          : [`проверьте файл ${confFile}`],
      });
    }
    conf = r.vars;
  }

  // Переменные окружения важнее conf.env (как у dotenv без override)
  const v = (k) => (env[k] !== undefined ? env[k] : conf[k]);
  const on = (k, d) => String(v(k) ?? d).toLowerCase() === 'true';
  const configured = fatal.length === 0;

  // ── Секрет входа ─────────────────────────────────────────────────────
  const secret = v('JWT_SECRET');
  if (configured && (!secret || secret.length < 32)) {
    const item = {
      problem: secret
        ? 'JWT_SECRET короче 32 символов — секрет входа легко подобрать.'
        : 'JWT_SECRET не задан — после каждого перезапуска все пользователи будут выходить из приложения.',
      fix: ['openssl rand -hex 32', 'результат впишите в conf.env: JWT_SECRET=<вывод команды>'],
    };
    (String(v('LOG_LEVEL')).toLowerCase() === 'production' ? fatal : warn).push(item);
  }

  // ── Пользователи и ключ ─────────────────────────────────────────────
  const usersFile = path.resolve(cwd, v('USERS_FILE') || './data/users.enc');
  const keyFile = path.resolve(cwd, v('AUTH_KEY_FILE') || './data/auth.key');
  const usersExist = fsImpl.existsSync(usersFile);
  if (usersExist && !v('AUTH_MASTER_KEY') && !fsImpl.existsSync(keyFile)) {
    fatal.push({
      problem: `Есть файл пользователей ${usersFile}, но нет ключа ${keyFile}: без ключа пользователей не расшифровать. ` +
        'Новый ключ сервер создавать не будет — старые учётные записи стали бы недоступны навсегда.',
      fix: [
        `восстановите ключ из резервной копии в ${keyFile} (${INSTALL}, раздел 12) и запустите снова;`,
        'или начните с чистого списка пользователей (все учётные записи и привязки Telegram пропадут):',
        `  mv ${usersFile} ${usersFile}.old — при запуске создастся пользователь из DEFAULT_USER_* в conf.env`,
      ],
    });
  } else if (!usersExist && configured) {
    const name = v('DEFAULT_USER_NAME') || 'poddy';
    info.push(`Первый запуск: будет создан пользователь «${name}» (уровень ${v('DEFAULT_USER_LEVEL') || 3}, объект ${v('DEFAULT_USER_DID') || 'poddy_base'}).`);
    if (!v('DEFAULT_USER_DID')) {
      warn.push({
        problem: 'DEFAULT_USER_DID не задан — первый пользователь попадёт на объект «poddy_base», а не на ваш.',
        fix: ['впишите в conf.env DEFAULT_USER_DID=<dID объекта> (тот же, что в Node-RED, INSTALL.md раздел 0)'],
      });
    }
    if (!v('DEFAULT_USER_PASSWORD')) {
      info.push('DEFAULT_USER_PASSWORD не задан — временный пароль будет напечатан в журнале ниже; смените его после входа.');
    }
  }

  // ── Каталог конфигураций DATA_DIR ───────────────────────────────────
  // Не задан — .configData (envLoader.dataDir, одно правило для всех модулей); задан пустым — ошибка:
  // это почти всегда недописанная строка, а не желание писать в текущую папку
  const rawDataDir = v('DATA_DIR');
  const dataDirPath = path.resolve(cwd, dataDir({ DATA_DIR: rawDataDir }));
  if (rawDataDir !== undefined && !String(rawDataDir).trim()) {
    fatal.push({
      problem: 'DATA_DIR задан пустым — непонятно, где хранить конфигурации объектов, уведомления и сценарии.',
      fix: ["впишите в conf.env DATA_DIR='./.configData' (по умолчанию) или удалите строку DATA_DIR"],
    });
  } else if (fsImpl.existsSync(dataDirPath) && !fsImpl.statSync(dataDirPath).isDirectory()) {
    fatal.push({
      problem: `DATA_DIR указывает на файл, а не на папку: ${dataDirPath}.`,
      fix: [`переименуйте файл или укажите в conf.env другую папку: DATA_DIR='./.configData'`],
    });
  }

  // ── Права на каталоги данных ────────────────────────────────────────
  const dirs = new Set([path.dirname(usersFile), dataDirPath]);
  for (const dir of dirs) {
    const target = existingDir(dir, fsImpl);
    if (!writable(target, fsImpl)) {
      fatal.push({
        problem: `Нет прав на запись в ${target} (сервер запущен от пользователя ${user}): ` +
          'пользователи, настройки и уведомления не сохранятся.',
        fix: [`sudo chown -R ${user}: ${target}`],
      });
    }
  }

  // ── Включённые службы без настройки ─────────────────────────────────
  if (configured) {
    if (on('MODBUS_ENABLED', 'true') && !v('MODBUS_DEVICES')) {
      warn.push({
        problem: 'Modbus TCP включён (MODBUS_ENABLED не задан или true), но устройства не описаны (MODBUS_DEVICES).',
        fix: ['нет Modbus — впишите в conf.env MODBUS_ENABLED=false', 'есть — опишите устройства: docs/modbus-tcp.md'],
      });
    }
    if (on('MODBUS_RTU_ENABLED', 'false')) {
      const rtu = path.resolve(cwd, v('MODBUS_RTU_CONF') || './modBus/modbusConf.json');
      if (!fsImpl.existsSync(rtu)) {
        warn.push({
          problem: `Modbus RTU включён, но нет файла конфигурации ${rtu}.`,
          fix: ['создайте его по docs/modbus-rtu.md или впишите MODBUS_RTU_ENABLED=false'],
        });
      }
    }
    if (on('TELEGRAM_ENABLED', 'false') && !v('TELEGRAM_BOT_TOKEN')) {
      warn.push({
        problem: 'Telegram включён (TELEGRAM_ENABLED=true), но нет TELEGRAM_BOT_TOKEN — бот не запустится.',
        fix: ['токен выдаёт @BotFather: docs/telegram.md', 'или TELEGRAM_ENABLED=false'],
      });
    }
  }

  return { fatal, warn, info };
}

function format({ fatal, warn, info }) {
  const lines = [];
  const item = (mark, n, { problem, fix }) => {
    lines.push(`[startup] ${mark} ${n}) ${problem}`);
    if (fix?.length) {
      lines.push('[startup]    Что сделать:');
      for (const f of fix) lines.push(`[startup]      ${f}`);
    }
  };
  if (fatal.length) {
    lines.push(`[startup] ✖ Сервер не запущен: ошибок настройки — ${fatal.length}. Исправьте и запустите снова.`);
    fatal.forEach((f, i) => item('✖', i + 1, f));
  }
  if (warn.length) {
    lines.push(`[startup] ⚠ Предупреждений настройки — ${warn.length} (сервер работает, но не всё):`);
    warn.forEach((w, i) => item('⚠', i + 1, w));
  }
  for (const i of info) lines.push(`[startup] ${i}`);
  return lines;
}

// Вывод через logger: проблемы — одним блоком logErrorMessage (пишется на любом уровне, кроме none),
// остальное — logInfoMessage
function defaultPrint(text, problem) {
  const logger = require('./logger.js');
  if (problem) logger.logErrorMessage(text);
  else logger.logInfoMessage(text);
}

// Проверка при запуске: пишет итог в журнал; при критичных ошибках завершает процесс с кодом 78
function run({ exit = (code) => process.exit(code), print = defaultPrint, load = loadEnv, ...opts } = {}) {
  const env = load();
  if (env.moved) {
    print(`[startup] Запуск из ${env.startedIn}: conf.env найден в папке сервера ${env.dir} — работаем из неё ` +
      '(относительные пути conf.env считаются от неё).', false);
  }
  const result = checkStartup(opts);
  const problems = format({ ...result, info: [] });
  const notes = format({ fatal: [], warn: [], info: result.info });
  if (problems.length) print(problems.join('\n'), true);
  if (notes.length) print(notes.join('\n'), false);
  if (result.fatal.length) exit(EXIT_CONFIG);
  return result;
}

module.exports = { checkStartup, format, run, EXIT_CONFIG };
