// services/scenarioCatalog.js
// Каталог точек объекта для автоматики (сценарии, регуляторы) — чистые функции.
//
//   buildCatalog(config, manifest) → { points: { 'request|room|item': точка }, signature }
//     config   — config-файл объекта (<dID>_config.json): все точки, которые знает сервер,
//                в том числе Modbus и уставки приложения;
//     manifest — описание устройств от Node-RED (<dID>_devices.json): тип, запись, min/max.
//   Запись: sensors — нет; setpoints и system — да (команда пишется в config-файл и уходит в
//   Node-RED или мост Modbus), кроме точек, которые описание устройств помечает «только чтение».
//
//   initialValues(config, { now, maxSensorAgeMs }) → { key: { value, ts } } — значения при старте:
//   setpoints и system (состояние, которое хранит сервер) и свежие sensors.
'use strict';

const REQUESTS = ['sensors', 'system', 'setpoints'];
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;

const pointKey = (request, room, item) => `${request}|${room}|${item}`;

function rooms(config) {
  return Object.entries(config && typeof config === 'object' ? config : {})
    .filter(([room, r]) => room !== 'init' && r && typeof r === 'object' && !Array.isArray(r));
}

function typeOf(entry) {
  const t = entry && entry.type;
  if (t === 'bool' || typeof entry?.value === 'boolean') return 'bool';
  if (t === 'str' || (typeof entry?.value === 'string' && !Number.isFinite(Number(entry.value)))) return 'str';
  return 'num';
}

function buildCatalog(config, manifest) {
  const points = {};
  for (const [room, r] of rooms(config)) {
    for (const request of REQUESTS) {
      for (const [item, entry] of Object.entries(r[request] || {})) {
        points[pointKey(request, room, item)] = {
          request, room, item_name: item, type: typeOf(entry),
          writable: request !== 'sensors', min: null, max: null, source: 'config',
        };
      }
    }
  }
  for (const dev of (manifest && Array.isArray(manifest.devices)) ? manifest.devices : []) {
    for (const p of Array.isArray(dev.points) ? dev.points : []) {
      if (!REQUESTS.includes(p.request) || !p.room || !p.item_name) continue;
      const key = pointKey(p.request, p.room, p.item_name);
      points[key] = {
        request: p.request, room: p.room, item_name: p.item_name, type: p.type || 'num',
        writable: Boolean(p.writable),
        min: Number.isFinite(p.min) ? p.min : null,
        max: Number.isFinite(p.max) ? p.max : null,
        source: 'devices', device: dev.id,
      };
    }
  }
  const signature = Object.keys(points).sort().map((k) => `${k}:${points[k].writable ? 1 : 0}`).join(',');
  return { points, signature };
}

// «21.12.2026, 10:00:00» (toLocaleString ru-RU, Москва) → мс; null — не разобрать
function parseRuDate(s) {
  const m = /^(\d{2})\.(\d{2})\.(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(s || '').trim());
  if (!m) return null;
  const [, d, mo, y, h, mi, sec] = m.map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, sec || 0) - MSK_OFFSET_MS;
}

// Строка из файла: число в строке — число (так значения приходят и от устройств)
function normalizeValue(v) {
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return v;
}

function initialValues(config, { now = Date.now(), maxSensorAgeMs = 10 * 60 * 1000 } = {}) {
  const values = {};
  for (const [room, r] of rooms(config)) {
    for (const request of REQUESTS) {
      for (const [item, entry] of Object.entries(r[request] || {})) {
        if (!entry || typeof entry !== 'object' || entry.value === undefined || entry.value === null) continue;
        const ts = parseRuDate(entry.lastUpdate);
        if (request === 'sensors' && (ts === null || now - ts > maxSensorAgeMs)) continue;
        values[pointKey(request, room, item)] = { value: normalizeValue(entry.value), ts: ts === null ? now : Math.min(ts, now) };
      }
    }
  }
  return values;
}

module.exports = { buildCatalog, initialValues, parseRuDate, normalizeValue, pointKey, REQUESTS };
