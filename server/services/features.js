// services/features.js
// Модули сервера, которые включаются переменной conf.env. Клиент получает их при входе
// (loginSuccess.features) и прячет выключенное: меню, настройки, кнопки.
//   statistics — STATISTICS_ENABLED=true (по умолчанию выключена: SQLite, таймеры и подписки
//                не создаются, docs/statistics.md)
'use strict';

const on = (v) => String(v || '').trim().toLowerCase() === 'true';

function fromEnv(env = process.env) {
  return { statistics: on(env.STATISTICS_ENABLED) };
}

const features = fromEnv();

module.exports = { features, fromEnv };
