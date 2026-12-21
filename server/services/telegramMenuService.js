// services/telegramMenuService.js
// Что видно в меню Telegram-бота (/info, кнопки «Всё», «Комнаты», «Параметры», «Камеры») — docs/telegram.md.
//   <DATA_DIR>/<dID>_telegram_menu.json — { hidden: { rooms, groups, items, cameras }, updatedAt, updatedBy }
//     rooms   — ключи комнат (room01, common);
//     groups  — группы параметров по базовому ключу (dTemp, dBat, dConnect…) — скрываются во всех комнатах;
//     items   — отдельные параметры «<room>|<section>|<item>» (sensors / system);
//     cameras — id камер из cameras.json.
// Нет файла — видно всё. На уведомления (они приходят всегда), /set, /alarm и /mode настройка не влияет.
//
//   get/telegramMenu  → response/telegramMenu { hidden, updatedAt, updatedBy }        (уровень 3)
//   post/telegramMenu { hidden } — весь список целиком                              (уровень 3)
//                     → response/telegramMenuSuccess; всем окнам объекта — response/telegramMenu
// После записи бот перестраивает меню объекта (onChange): старые кнопки скрытого показывают «скрыто».
'use strict';

const WebSocket = require('ws');
const Joi = require('joi');
const logger = require('./logger.js');
const { readFileIfExists, writeFileSafely, resolveConfigPath } = require('./configStore');

const KEY_RE = /^[\p{L}\p{N}_|-]{1,140}$/u;
const MAX_KEYS = 1000;
const LISTS = ['rooms', 'groups', 'items', 'cameras'];

function serviceError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const list = () => Joi.array().items(Joi.string().pattern(KEY_RE)).max(MAX_KEYS).unique().default([]);
const changeSchema = Joi.object({
  hidden: Joi.object(Object.fromEntries(LISTS.map((k) => [k, list()]))).required().prefs({ stripUnknown: true }),
}).prefs({ stripUnknown: true });

const emptyHidden = () => Object.fromEntries(LISTS.map((k) => [k, []]));

// Данные файла → { hidden, updatedAt, updatedBy }; испорченное поле — пустой список
function normalize(data) {
  const hidden = emptyHidden();
  for (const k of LISTS) {
    const v = data?.hidden?.[k];
    if (Array.isArray(v)) hidden[k] = [...new Set(v.filter((x) => typeof x === 'string' && KEY_RE.test(x)))].slice(0, MAX_KEYS);
  }
  return { hidden, updatedAt: data?.updatedAt || null, updatedBy: data?.updatedBy || null };
}

function createTelegramMenuService({ wsManager, auth, now = Date.now }) {
  const listeners = new Set();

  async function get(dID) {
    const file = await readFileIfExists(dID, 'telegram_menu');
    return normalize(file?.data);
  }

  function broadcast(dID, state) {
    const raw = JSON.stringify({ type: 'response', request: 'telegramMenu', name: dID, payload: state });
    let sent = 0;
    for (const { clientId, connection } of wsManager.getUserConnections('VUE_connections', dID)) {
      const session = auth.getSession(clientId);
      if (!session || session.dID !== dID || (session.level || 0) < 3) continue;
      if (!connection.ws || connection.ws.readyState !== WebSocket.OPEN) continue;
      try {
        connection.ws.send(raw);
        sent++;
      } catch (e) {
        logger.logErrorMessage(`[telegramMenuService] - broadcast → ${clientId}: ${e.message}`);
      }
    }
    return sent;
  }

  async function change(dID, raw, actor) {
    const { error, value } = changeSchema.validate(raw || {});
    if (error) throw serviceError('BAD_MENU', `Неверная настройка меню: ${error.message}`);
    const state = { hidden: value.hidden, updatedAt: new Date(now()).toISOString(), updatedBy: actor?.username || null };
    await writeFileSafely(resolveConfigPath(dID, 'telegram_menu'), JSON.stringify(state, null, 2));
    const counts = LISTS.map((k) => `${k} ${state.hidden[k].length}`).join(', ');
    logger.logInfoMessage(`[telegramMenuService] - ${dID}: скрыто в меню Telegram — ${counts} (${actor?.username || '—'})`);
    for (const fn of listeners) {
      try {
        fn(dID, state);
      } catch (e) {
        logger.logErrorMessage(`[telegramMenuService] - onChange: ${e.message}`);
      }
    }
    return { ...state, delivered: broadcast(dID, state) };
  }

  // Подписка на изменения (бот сбрасывает кеш меню объекта)
  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { get, change, broadcast, onChange };
}

let instance = null;
function getService() {
  if (!instance) {
    instance = createTelegramMenuService({
      wsManager: require('../classes/wsManager.js'),
      auth: require('./auth.js'),
    });
  }
  return instance;
}

module.exports = { createTelegramMenuService, normalize, emptyHidden, get: getService };
