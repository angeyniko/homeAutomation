// services/paramTitleService.js
// Свои названия параметров объекта (docs/param-titles.md): «Температура» → «Температура на улице».
//   <DATA_DIR>/<dID>_titles.json — { "<room>|<section>|<item>": { title, updatedAt, updatedBy } }
//
// Универсально для любых устройств: ключ — комната, раздел (sensors / system / setpoints) и имя точки,
// как в <dID>.json. Название накладывается на room._meta["<section>|<item>"].title — его уже читают
// приложение (плашки, сценарии, уведомления) и Telegram-бот (objectView). Файл конфигурации Node-RED
// и devices.json не меняются.
//
//   get/paramTitles  → response/paramTitles { items: { key: title } }                 (уровень 1)
//   post/paramTitles { room, section, item, title } — '' возвращает стандартное название (уровень 3)
//                    → response/paramTitlesSuccess { key, title }; всем окнам объекта — response/paramTitles
// Уведомление этого параметра (если есть) получает новое название — в окне и Telegram видно новое.
'use strict';

const WebSocket = require('ws');
const Joi = require('joi');
const logger = require('./logger.js');
const { readFileIfExists, writeFileSafely, resolveConfigPath } = require('./configStore');

const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ITEM_RE = /^[\p{L}\p{N}_-]{1,64}$/u;
const SECTIONS = ['sensors', 'system', 'setpoints'];
const MAX_TITLES = 500;

function serviceError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const keyOf = (room, section, item) => `${room}|${section}|${item}`;

const changeSchema = Joi.object({
  room: Joi.string().pattern(ROOM_RE).required(),
  section: Joi.string().valid(...SECTIONS).required(),
  item: Joi.string().pattern(ITEM_RE).required(),
  title: Joi.string().trim().max(60).allow('').required(),
}).prefs({ stripUnknown: true });

// { key: title } из файла
function plain(data) {
  return Object.fromEntries(Object.entries(data || {})
    .filter(([, v]) => v && typeof v.title === 'string' && v.title)
    .map(([k, v]) => [k, v.title]));
}

// Копия конфигурации, где room._meta["<section>|<item>"].title — свои названия (для Telegram и служб сервера)
function applyTitles(config, titles) {
  const entries = Object.entries(titles || {});
  if (!entries.length || !config || typeof config !== 'object') return config;
  const out = { ...config };
  for (const [key, title] of entries) {
    const [room, section, item] = key.split('|');
    const r = out[room];
    if (!r || typeof r !== 'object') continue;
    const metaKey = `${section}|${item}`;
    out[room] = { ...r, _meta: { ...(r._meta || {}), [metaKey]: { ...(r._meta?.[metaKey] || {}), title } } };
  }
  return out;
}

function createParamTitleService({
  wsManager, auth, now = Date.now,
  defaultTitle = (item) => item,
  getNotificationService = () => null,
}) {
  async function list(dID) {
    const file = await readFileIfExists(dID, 'titles');
    return plain(file?.data);
  }

  function broadcast(dID, items) {
    const raw = JSON.stringify({ type: 'response', request: 'paramTitles', name: dID, payload: { items } });
    let sent = 0;
    for (const { clientId, connection } of wsManager.getUserConnections('VUE_connections', dID)) {
      const session = auth.getSession(clientId);
      if (!session || session.dID !== dID) continue;
      if (!connection.ws || connection.ws.readyState !== WebSocket.OPEN) continue;
      try {
        connection.ws.send(raw);
        sent++;
      } catch (e) {
        logger.logErrorMessage(`[paramTitleService] - broadcast → ${clientId}: ${e.message}`);
      }
    }
    return sent;
  }

  // Уведомление параметра — с новым названием (иначе окно и Telegram показывали бы прежнее)
  async function renameNotification(dID, { room, section, item }, title, actor) {
    const svc = getNotificationService();
    if (!svc) return;
    try {
      const items = (await require('./notificationStore.js').createNotificationStore().list(dID)) || {};
      const current = items[`${room}:${section}:${item}`];
      if (!current || current.title === title) return;
      await svc.applyChange(dID, 'edit', { ...current, title }, actor);
    } catch (e) {
      logger.logErrorMessage(`[paramTitleService] - ${dID}: название в уведомлении: ${e.message}`);
    }
  }

  async function change(dID, raw, actor) {
    const { error, value } = changeSchema.validate(raw || {});
    if (error) throw serviceError('BAD_TITLE', `Неверное название: ${error.message}`);
    const key = keyOf(value.room, value.section, value.item);
    const file = await readFileIfExists(dID, 'titles');
    const data = { ...(file?.data || {}) };
    if (value.title) {
      if (!data[key] && Object.keys(data).length >= MAX_TITLES) throw serviceError('LIMIT', `Не больше ${MAX_TITLES} своих названий`);
      data[key] = { title: value.title, updatedAt: new Date(now()).toISOString(), updatedBy: actor?.username || null };
    } else {
      delete data[key];
    }
    await writeFileSafely(resolveConfigPath(dID, 'titles'), JSON.stringify(data, null, 2));
    const items = plain(data);
    logger.logInfoMessage(`[paramTitleService] - ${dID}/${key}: «${value.title || 'стандартное'}» (${actor?.username || '—'})`);
    await renameNotification(dID, value, value.title || defaultTitle(value.item), actor);
    return { key, title: value.title, delivered: broadcast(dID, items) };
  }

  return { list, change, broadcast };
}

let instance = null;
function get() {
  if (!instance) {
    instance = createParamTitleService({
      wsManager: require('../classes/wsManager.js'),
      auth: require('./auth.js'),
      defaultTitle: (item) => require('./objectView.js').paramTitle(item),
      getNotificationService: () => require('./notificationService.js').get(),
    });
  }
  return instance;
}

module.exports = { createParamTitleService, applyTitles, keyOf, get };
