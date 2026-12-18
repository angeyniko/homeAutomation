// services/serviceConfig.js
// Демонстрационный период и техническое обслуживание (conf.env):
//   DEMO_MODE=true|false, DEMO_END_DATE           — с этой даты клиент при каждом нажатии сообщает об окончании демо;
//   MAINTENANCE_ENABLED=true|false, MAINTENANCE_DATE, MAINTENANCE_URL
//                                                 — с этой даты раз в месяц напоминание о ТО со ссылкой на сайт.
// Дата — ГГГГ-ММ-ДД или ДД.ММ.ГГГГ, наступает в 00:00 по Москве. Неверная дата — функция выключена,
// причина в ERRORS (пишется в лог при старте). Клиент получает данные в loginSuccess (поле service).
'use strict';

require('./authConfig'); // загружает conf.env

const MSK_OFFSET_MS = 3 * 60 * 60 * 1000; // UTC+3, без перехода на летнее время

const isOn = (v) => String(v ?? '').trim().toLowerCase() === 'true';

// Начало суток по Москве, мс; null — дата неверна
function parseDate(value) {
  const s = String(value ?? '').trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const ru = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(s);
  if (!iso && !ru) return null;
  const [y, m, d] = (iso ? iso.slice(1) : ru.slice(1).reverse()).map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  // 31.02 и подобные Date переносит на следующий месяц — считаем ошибкой
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== m - 1 || utc.getUTCDate() !== d) return null;
  return utc.getTime() - MSK_OFFSET_MS;
}

// Ссылка открывается у пользователя: только http(s)
function parseUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function readServiceConfig(env = process.env) {
  const errors = [];
  let demo = null;
  let maintenance = null;

  if (isOn(env.DEMO_MODE)) {
    const endsAt = parseDate(env.DEMO_END_DATE);
    if (endsAt === null) errors.push('DEMO_MODE=true, но DEMO_END_DATE не задана или неверна (ГГГГ-ММ-ДД) — демо-период не действует');
    else demo = { endsAt };
  }

  if (isOn(env.MAINTENANCE_ENABLED)) {
    const dueAt = parseDate(env.MAINTENANCE_DATE);
    if (dueAt === null) {
      errors.push('MAINTENANCE_ENABLED=true, но MAINTENANCE_DATE не задана или неверна (ГГГГ-ММ-ДД) — напоминание о ТО не действует');
    } else {
      const url = parseUrl(env.MAINTENANCE_URL);
      if (!url) errors.push('MAINTENANCE_URL не задан или неверен (нужен http:// или https://) — напоминание о ТО будет без ссылки');
      maintenance = { dueAt, url };
    }
  }

  return { demo, maintenance, errors };
}

const current = readServiceConfig();

// Для клиента; now — часы сервера: на устройстве пользователя они могут быть неверны
// serverVersion — приложение сравнивает её со своей (экран «Настройки»: версии должны совпадать)
// passwordMinLength — подсказка и проверка на странице смены пароля (AUTH_MIN_PASSWORD_LEN; проверяет всё равно сервер)
function clientInfo(now = Date.now()) {
  return {
    now, demo: current.demo, maintenance: current.maintenance,
    serverVersion: require('./version.js').VERSION,
    passwordMinLength: require('./authConfig.js').MIN_PASSWORD_LEN,
  };
}

module.exports = { parseDate, parseUrl, readServiceConfig, clientInfo, ERRORS: current.errors };
