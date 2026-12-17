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
//     в описании нет (удалённые из devices.json или пришедшие из другого источника, например Modbus);
//     новое описание само рассылается приложениям этого dID с уровнем EDIT_LEVEL (response/devices);
//   • редактор устройств (post/devicesEdit): правка уходит в Node-RED этого dID, он проверяет её
//     тем же разбором, пишет devices.json и отвечает init/devicesEditResult { reqId, ok, ... }.
'use strict';

const crypto = require('crypto');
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
  // Исходный текст devices.json (для редактора); проверяет и хранит его Node-RED
  config: Joi.object().unknown(true).allow(null).default(null),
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
const EDIT_LEVEL = 3;              // редактор устройств — администратор
const EDIT_TIMEOUT_MS = 10000;     // ответ Node-RED на правку
const EDIT_ACTIONS = ['add', 'edit', 'delete', 'rooms'];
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

function editError(code, message, extra = {}) {
  const e = new Error(message);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

function createDeviceCatalog({
  store = configStore, wsManager = null, log = logger,
  getLevel = () => 0, uuid = () => crypto.randomUUID(), editTimeoutMs = EDIT_TIMEOUT_MS,
} = {}) {
  const pendingEdits = new Map(); // reqId → { dID, resolve, reject, timer }

  // Новое описание — администраторам этого dID (экран «Устройства» обновится сам)
  function pushManifest(dID, payload) {
    if (!wsManager) return 0;
    let sent = 0;
    for (const { clientId } of wsManager.getUserConnections('VUE_connections', dID)) {
      if (getLevel(clientId) < EDIT_LEVEL) continue;
      if (wsManager.sendToConnection('VUE_connections', clientId, 'response', 'devices', dID, payload)) sent++;
    }
    return sent;
  }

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

    if (isNew) {
      try {
        pushManifest(dID, await getForApp(dID));
      } catch (e) {
        log.logErrorMessage(`[deviceCatalog] - ${dID}: рассылка описания: ${e.message}`);
      }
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

  // Правка из приложения → Node-RED объекта; ответ — промис с результатом Node-RED
  function edit(dID, request, actor) {
    const { action, baseVersion } = request || {};
    if (!EDIT_ACTIONS.includes(action)) return Promise.reject(editError('BAD_REQUEST', `неизвестное действие ${action}`));
    if (typeof baseVersion !== 'string' || !baseVersion) return Promise.reject(editError('BAD_REQUEST', 'нет baseVersion'));
    const conns = wsManager ? wsManager.getUserConnections('nRED_connections', dID) : [];
    const conn = conns.find((c) => c.connection?.ws && c.connection.ws.readyState === 1);
    if (!conn) return Promise.reject(editError('NODERED_OFFLINE', 'Node-RED объекта не подключён — правка невозможна'));

    const reqId = uuid();
    const payload = { reqId, action, baseVersion };
    for (const k of ['id', 'device', 'rooms']) if (request[k] !== undefined) payload[k] = request[k];
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingEdits.delete(reqId);
        reject(editError('TIMEOUT', 'Node-RED не ответил на правку'));
      }, editTimeoutMs);
      pendingEdits.set(reqId, { dID, resolve, reject, timer });
      try {
        conn.connection.ws.send(JSON.stringify({ type: 'post', request: 'devicesEdit', name: dID, payload }));
        log.logInfoMessage(`[deviceCatalog] - ${dID}: правка ${action}${request.id ? ` ${request.id}` : ''} от ${actor?.username || '?'} → Node-RED`);
      } catch (e) {
        clearTimeout(timer);
        pendingEdits.delete(reqId);
        reject(editError('NODERED_OFFLINE', `Node-RED: ${e.message}`));
      }
    });
  }

  // Ответ Node-RED: init/devicesEditResult — только от Node-RED того же dID
  function onEditResult(dID, result) {
    const p = pendingEdits.get(result?.reqId);
    if (!p || p.dID !== dID) return false;
    clearTimeout(p.timer);
    pendingEdits.delete(result.reqId);
    if (result.ok) {
      log.logInfoMessage(`[deviceCatalog] - ${dID}: правка выполнена (${result.what || result.action}), резервная копия ${result.backup}`);
      p.resolve({ action: result.action, what: result.what, backup: result.backup, warnings: result.warnings || [] });
    } else {
      p.reject(editError(result.code || 'NODERED_ERROR', result.error || 'Node-RED отклонил правку', { warnings: result.warnings || [] }));
    }
    return true;
  }

  return { accept, getForApp, edit, onEditResult, EDIT_LEVEL };
}

let instance = null;
module.exports = {
  createDeviceCatalog,
  validateManifest,
  applyRooms,
  init: (deps) => { instance = createDeviceCatalog(deps); return instance; },
  get: () => {
    if (!instance) {
      const auth = require('./auth');
      instance = createDeviceCatalog({
        wsManager: require('../classes/wsManager'),
        getLevel: (clientId) => auth.getSession(clientId)?.level || 0,
      });
    }
    return instance;
  },
};
