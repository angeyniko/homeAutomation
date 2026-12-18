// services/cameraAlertStore.js
// Что делать при движении в кадре — настройки камер объекта (docs/camera-alerts.md):
//   <DATA_DIR>/<dID>_camera_alerts.json — { "<cameraId>": settings }
//
// settings: {
//   notify:  true|false  — текстовое уведомление «Движение: <камера>» (куда — channel)
//   photo:   true|false  — последний кадр камеры в Telegram
//   video:   true|false  — видеоклип CLIP_SECONDS секунд в Telegram
//   channel: 'web' | 'telegram' | 'both' — куда идёт текстовое уведомление
//   message:   своё сообщение вместо «Камера заметила движение» ('' — стандартное)
//   modes:     [id]          — действует, только когда включены ВСЕ эти режимы ([] — всегда)
//   intervals: [{from,to}]   — время суток по Москве, как у уведомлений ([] — круглые сутки)
//   periods:   [...]         — даты / дни месяца / дни недели, как у уведомлений ([] — всегда)
//   updatedAt, updatedBy
// }
// Камеры без записи ведут себя как раньше: только видео в Telegram (DEFAULTS).
'use strict';

const Joi = require('joi');
const { MODE_IDS, conflictOf } = require('./modeStore');
const { readFileIfExists, writeFileSafely, resolveConfigPath } = require('./configStore');
const { periodSchema, TIME_RE, CHANNELS } = require('./notificationStore.js');

const CAMERA_RE = /^[A-Za-z0-9_-]{1,64}$/;

const DEFAULTS = Object.freeze({
  notify: false,
  photo: false,
  video: true,
  channel: 'telegram',
  message: '',
  modes: [],
  intervals: [],
  periods: [],
});

function storeError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const settingsSchema = Joi.object({
  notify: Joi.boolean().default(DEFAULTS.notify),
  photo: Joi.boolean().default(DEFAULTS.photo),
  video: Joi.boolean().default(DEFAULTS.video),
  channel: Joi.string().valid(...CHANNELS).default(DEFAULTS.channel),
  message: Joi.string().trim().max(200).allow('').default(''),
  modes: Joi.array().items(Joi.string().valid(...MODE_IDS)).max(MODE_IDS.length).unique().default([]),
  intervals: Joi.array().items(Joi.object({
    from: Joi.string().pattern(TIME_RE).required(),
    to: Joi.string().pattern(TIME_RE).required(),
  })).max(10).default([]),
  periods: Joi.array().items(periodSchema).max(10).default([]),
}).prefs({ stripUnknown: true });

function validateSettings(raw) {
  const { error, value } = settingsSchema.validate(raw || {}, { abortEarly: true });
  if (error) throw storeError('BAD_CAMERA_ALERT', `Неверные настройки камеры: ${error.message}`);
  const conflict = conflictOf(value.modes);
  if (conflict) throw storeError('BAD_CAMERA_ALERT', `${conflict[0].toUpperCase()}${conflict.slice(1)} — оповещения камеры никогда не сработают`);
  const bad = value.periods.find((p) => p.type === 'dates' && p.from > p.to);
  if (bad) throw storeError('BAD_CAMERA_ALERT', `Период ${bad.from} — ${bad.to}: дата начала позже окончания`);
  return value;
}

// Настройки камеры с умолчаниями (записи нет — DEFAULTS)
const withDefaults = (s) => ({ ...DEFAULTS, ...(s || {}) });

function createCameraAlertStore({ now = Date.now } = {}) {
  // Все записанные настройки объекта: { cameraId: settings } ({} — файла нет)
  async function list(dID) {
    const file = await readFileIfExists(dID, 'camera_alerts');
    return file ? file.data : {};
  }

  async function get(dID, cameraId) {
    return withDefaults((await list(dID))[cameraId]);
  }

  async function save(dID, cameraId, raw, actor) {
    if (!CAMERA_RE.test(String(cameraId || ''))) throw storeError('BAD_CAMERA_ALERT', 'Не указана камера');
    const settings = validateSettings(raw);
    const items = {
      ...(await list(dID)),
      [cameraId]: { ...settings, updatedAt: new Date(now()).toISOString(), updatedBy: actor?.username || null },
    };
    await writeFileSafely(resolveConfigPath(dID, 'camera_alerts'), JSON.stringify(items, null, 2));
    return { items, cameraId };
  }

  return { list, get, save };
}

module.exports = { createCameraAlertStore, validateSettings, withDefaults, DEFAULTS };
