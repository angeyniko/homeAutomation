// services/deviceCatalog.js — описание устройств объекта от Node-RED.
//
// Node-RED — хозяин devices.json. После подключения и после каждого перечитывания файла он
// присылает описание: { type: 'init', request: 'devices', name: dID, payload: manifest }.
//   manifest = { version, loadedAt, source: 'file' | 'lastGood', warnings: [..],
//                rooms: { room01: { title, group } },
//                devices: [{ id, title, topic, room, timeoutSec, connectItem,
//                            points: [{ request, room, item_name, type, writable, min, max }] }] }
//
// Что делает сервер:
//   • хранит копию в .configData/<dID>_devices.json (только чтение, источник — Node-RED);
//   • названия и группы комнат из rooms переносит в config-файл объекта: раньше они
//     записывались только при создании комнаты; комнаты с точками создаёт сразу;
//   • изменилась структура config-файла → рассылает его открытым приложениям этого dID:
//     новая комната видна без перезагрузки страницы;
//   • по запросу приложения (get/devices) отдаёт описание и точки config-файла, которых
//     в описании нет (удалённые из devices.json или пришедшие из другого источника, например Modbus).
'use strict';

const Joi = require('joi');
const cfg = require('./authConfig');
const configStore = require('./configStore');
const logger = require('./logger.js');

const NAME = Joi.string().pattern(/^[^\s|]{1,64}$/);
const REQUESTS = ['sensors', 'setpoints', 'system'];

const manifestSchema = Joi.object({
  version: Joi.string().max(64).required(),
  loadedAt: Joi.string().max(64).allow('', null),
  source: Joi.string().valid('file', 'lastGood').default('file'),
  warnings: Joi.array().items(Joi.string().max(500)).max(200).default([]),
  rooms: Joi.object().pattern(NAME, Joi.object({
    title: Joi.string().max(100).allow('').default(''),
    group: Joi.string().max(100).allow('').default(''),
  }).prefs({ stripUnknown: true })).max(500).default({}),
  devices: Joi.array().max(1000).items(Joi.object({
    id: Joi.string().max(128).required(),
    title: Joi.string().max(200).allow(''),
    topic: Joi.string().max(512).allow(''),
    room: NAME.allow(null),
    timeoutSec: Joi.number().min(0).allow(null),
    connectItem: NAME.allow(null),
    points: Joi.array().max(500).items(Joi.object({
      request: Joi.string().valid(...REQUESTS).required(),
      room: NAME.required(),
      item_name: NAME.required(),
      type: Joi.string().valid('num', 'bool', 'str').default('num'),
      writable: Joi.boolean().default(false),
      min: Joi.number().allow(null),
      max: Joi.number().allow(null),
    }).prefs({ stripUnknown: true })).default([]),
  }).prefs({ stripUnknown: true })).default([]),
}).prefs({ stripUnknown: true });

const MAX_POINTS = 5000;
const ROOM_KEY_RE = /^room/;

function validateManifest(manifest) {
  const { error, value } = manifestSchema.validate(manifest);
  if (error) return { error: error.message };
  const points = value.devices.reduce((n, d) => n + d.points.length, 0);
  if (points > MAX_POINTS) return { error: `точек ${points}, больше ${MAX_POINTS}` };
  return { value };
}

const pointsOf = (manifest) => manifest.devices.flatMap((d) => d.points);

// Комнаты описания → config-файл. Возвращает true, если config-файл изменён.
function applyRooms(config, manifest) {
  let changed = false;
  const withPoints = new Set(pointsOf(manifest).map((p) => p.room));
  for (const [key, room] of Object.entries(manifest.rooms)) {
    const cur = config[key];
    if (!cur) {
      if (!withPoints.has(key)) continue; // пустую комнату не создаём: в приложении ей нечего показать
      config[key] = {
        id: Object.keys(config).filter((k) => ROOM_KEY_RE.test(k)).length,
        title: room.title || `Комната-${key}`,
        group: room.group || '',
      };
      changed = true;
      continue;
    }
    if (typeof cur !== 'object') continue;
    if (room.title && cur.title !== room.title) { cur.title = room.title; changed = true; }
    if (room.group !== undefined && room.title && (cur.group || '') !== room.group) { cur.group = room.group; changed = true; }
  }
  return changed;
}

function createDeviceCatalog({ store = configStore, wsManager = null, log = logger } = {}) {
  // Новая конфигурация объекта — всем открытым приложениям этого dID (вошедшим: dID есть только у них)
  function pushConfig(dID, config) {
    if (!wsManager) return 0;
    let sent = 0;
    for (const { clientId } of wsManager.getUserConnections('VUE_connections', dID)) {
      if (wsManager.sendToConnection('VUE_connections', clientId, 'response', 'config', dID, config)) sent++;
    }
    return sent;
  }

  async function accept(dID, manifest) {
    if (!cfg.isValidDID(dID)) return { ok: false, error: 'недопустимый dID' };
    const { error, value } = validateManifest(manifest);
    if (error) {
      log.logErrorMessage(`[deviceCatalog] - ${dID}: описание устройств отклонено: ${error}`);
      return { ok: false, error };
    }

    const prev = await store.readFileIfExists(dID, 'devices');
    const stored = { ...value, receivedAt: new Date().toISOString() };
    const isNew = !prev || prev.data?.version !== value.version || prev.data?.source !== value.source;
    if (isNew) {
      await store.writeFileSafely(store.resolveConfigPath(dID, 'devices'), JSON.stringify(stored, null, 2));
    }

    const { data: config, filePath } = await store.readFileSafely(dID, 'config');
    const roomsChanged = applyRooms(config, value);
    let pushed = 0;
    if (roomsChanged) {
      await store.writeFileSafely(filePath, JSON.stringify(config, null, 2));
      pushed = pushConfig(dID, config);
    }

    const points = pointsOf(value).length;
    if (isNew || roomsChanged) {
      log.logInfoMessage(
        `[deviceCatalog] - ${dID}: устройств ${value.devices.length}, точек ${points}, ` +
        `замечаний ${value.warnings.length}, версия ${value.version}` +
        (roomsChanged ? `, комнаты обновлены (приложений: ${pushed})` : '')
      );
    }
    if (value.source === 'lastGood') {
      log.logErrorMessage(`[deviceCatalog] - ${dID}: devices.json в Node-RED не прочитан, работает рабочая копия: ${value.warnings[0] || ''}`);
    }
    return { ok: true, isNew, roomsChanged, pushed };
  }

  // Для приложения: описание и точки config-файла, которых в описании нет
  async function getForApp(dID) {
    const saved = await store.readFileIfExists(dID, 'devices');
    if (!saved) return { manifest: null, notInManifest: [] };
    const manifest = saved.data;
    const known = new Set(pointsOf(manifest).map((p) => `${p.request}|${p.room}|${p.item_name}`));
    const { data: config } = await store.readFileSafely(dID, 'config');
    const notInManifest = [];
    for (const [room, r] of Object.entries(config)) {
      if (!r || typeof r !== 'object' || room === 'init') continue;
      for (const request of REQUESTS) {
        for (const item of Object.keys(r[request] || {})) {
          if (!known.has(`${request}|${room}|${item}`)) notInManifest.push({ request, room, item_name: item });
        }
      }
    }
    return { manifest, notInManifest };
  }

  return { accept, getForApp };
}

let instance = null;
module.exports = {
  createDeviceCatalog,
  validateManifest,
  applyRooms,
  init: (deps) => { instance = createDeviceCatalog(deps); return instance; },
  get: () => {
    if (!instance) instance = createDeviceCatalog({ wsManager: require('../classes/wsManager') });
    return instance;
  },
};
