// services/statisticsConfig.js
// Что записывает статистика объекта: <DATA_DIR>/<dID>_statistics.json (docs/statistics.md)
//
//   { version: 2,
//     params:     { "<комната>|<параметр>": правило записи параметра },
//     regulators: { "<id регулятора>": { enabled } } — работа регулятора: измерено, уставка, нагрев/охлаждение
//     events:     { notifications, scenarios, regulators, modes, commands, connection } — какие события писать
//     views:      [{ id, title, series: [ключи], period }] — сохранённые графики }
//
// Правило параметра:
//   mode: 'change'   — при изменении не меньше threshold (0 — любое), плюс раз в heartbeatMin (0 — нет)
//   mode: 'interval' — раз в intervalMin минут: среднее / последнее / минимум / максимум за интервал
//   condition        — условие в формате сценариев (docs/scenarios.md): пишется, только пока выполняется
//
// Старый формат (до 0.0.4.1, «Аналитика» карточки) { комната: { параметр: [{ value, setpoint,
// devSetpoint, changeSeason, savePeriod, sensityRate }] } } переводится при чтении (migrateLegacy).
'use strict';

const Joi = require('joi');

const NAME_RE = /^[^\s|]{1,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REQUESTS = ['sensors', 'system', 'setpoints'];
const AGGS = ['avg', 'last', 'min', 'max'];
const PERIODS = ['day', 'week', 'month', 'year'];
const EVENT_TYPES = ['notifications', 'scenarios', 'regulators', 'modes', 'commands', 'connection'];
const LIMITS = { params: 200, regulators: 50, views: 30, viewSeries: 8 };
const RESERVED = Object.getOwnPropertyNames(Object.prototype);

function configError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const paramSchema = Joi.object({
  room: Joi.string().pattern(NAME_RE).invalid(...RESERVED).required(),
  item: Joi.string().pattern(NAME_RE).invalid(...RESERVED).required(),
  request: Joi.string().valid(...REQUESTS),
  title: Joi.string().max(100).allow(''),
  enabled: Joi.boolean().default(true),
  mode: Joi.string().valid('change', 'interval').default('change'),
  threshold: Joi.number().min(0).max(100000).default(0.5),
  heartbeatMin: Joi.number().integer().min(0).max(1440).default(60),
  intervalMin: Joi.number().integer().min(1).max(1440).default(5),
  agg: Joi.string().valid(...AGGS).default('avg'),
  condition: Joi.object().unknown(true).allow(null).default(null),
}).unknown(false);

const viewSchema = Joi.object({
  id: Joi.string().pattern(ID_RE).required(),
  title: Joi.string().min(1).max(100).required(),
  series: Joi.array().items(Joi.string().max(200)).min(1).max(LIMITS.viewSeries).required(),
  period: Joi.string().valid(...PERIODS).default('day'),
  events: Joi.array().items(Joi.string().valid(...EVENT_TYPES)).default([]),
}).unknown(false);

const eventsSchema = Joi.object(Object.fromEntries(EVENT_TYPES.map((t) => [t, Joi.boolean().default(true)]))).unknown(false);

const DEFAULT_EVENTS = Object.fromEntries(EVENT_TYPES.map((t) => [t, true]));

const paramId = (room, item) => `${room}|${item}`;

function validate(schema, raw, code) {
  const { value, error } = schema.validate(raw, { abortEarly: true, convert: true });
  if (error) throw configError(code, error.details[0].message);
  return value;
}

function validateParam(raw) {
  const p = validate(paramSchema, raw, 'BAD_PARAM');
  if (p.condition && (typeof p.condition !== 'object' || Array.isArray(p.condition))) {
    throw configError('BAD_PARAM', 'condition — объект условия (как when в сценарии)');
  }
  return p;
}

const validateView = (raw) => validate(viewSchema, raw, 'BAD_VIEW');
const validateEvents = (raw) => validate(eventsSchema, raw || {}, 'BAD_EVENTS');

// Старый формат: value → сам параметр, setpoint → его уставка (dTemp01 → sTemp01),
// savePeriod (минуты; 0 — «при отклонении») → интервал, sensityRate → порог изменения,
// changeSeason → события регуляторов (смена сезона). devSetpoint пропускается: ключа уставки
// устройства старый формат не хранит — серию задают заново (notes).
function setpointKeyOf(item) {
  const num = (/(\d+)$/.exec(item) || [])[1] || '';
  return `s${item.slice(1).replace(/\d+$/, '')}${num}`;
}

function isLegacy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== undefined) return false;
  return Object.values(raw).some((r) => r && typeof r === 'object' && Object.values(r).some(Array.isArray));
}

function migrateLegacy(raw) {
  const out = emptyConfig();
  const notes = [];
  const rule = (room, item, savePeriod, sensityRate) => {
    const sp = Number(savePeriod) || 0;
    return {
      room, item, enabled: true,
      mode: sp > 0 ? 'interval' : 'change',
      threshold: Number.isFinite(Number(sensityRate)) && Number(sensityRate) >= 0 ? Number(sensityRate) : 0.5,
      heartbeatMin: 60,
      intervalMin: sp > 0 ? Math.min(1440, Math.max(1, Math.round(sp))) : 5,
      agg: 'avg', condition: null,
    };
  };
  for (const [room, params] of Object.entries(raw)) {
    if (!NAME_RE.test(room) || !params || typeof params !== 'object') continue;
    for (const [item, list] of Object.entries(params)) {
      if (!NAME_RE.test(item) || !Array.isArray(list)) continue;
      for (const s of list) {
        if (!s || typeof s !== 'object') continue;
        if (s.value) out.params[paramId(room, item)] = rule(room, item, s.savePeriod, s.sensityRate);
        if (s.setpoint) {
          const sk = setpointKeyOf(item);
          out.params[paramId(room, sk)] = { ...rule(room, sk, 0, 0), request: 'setpoints', heartbeatMin: 0 };
        }
        if (s.changeSeason) out.events.regulators = true;
        if (s.devSetpoint) notes.push(`${room}/${item}: «уставка устройства» не перенесена — добавьте её параметр отдельно`);
        if (Number(s.savePeriod) > 1440) notes.push(`${room}/${item}: интервал ${s.savePeriod} мин сокращён до суток`);
      }
    }
  }
  return { config: out, notes };
}

function emptyConfig() {
  return { version: 2, params: {}, regulators: {}, events: { ...DEFAULT_EVENTS }, views: [] };
}

// Любой файл (новый, старый, повреждённый) → корректная конфигурация; ошибочные части отбрасываются
function normalize(raw) {
  if (isLegacy(raw)) return { ...migrateLegacy(raw), migrated: true };
  const out = emptyConfig();
  const notes = [];
  const src = raw && typeof raw === 'object' ? raw : {};
  for (const [id, p] of Object.entries(src.params || {}).slice(0, LIMITS.params)) {
    try {
      const v = validateParam(p);
      out.params[paramId(v.room, v.item)] = v;
    } catch (e) {
      notes.push(`параметр ${id}: ${e.message}`);
    }
  }
  for (const [id, r] of Object.entries(src.regulators || {}).slice(0, LIMITS.regulators)) {
    if (ID_RE.test(id) && !RESERVED.includes(id)) out.regulators[id] = { enabled: r?.enabled !== false };
  }
  try {
    out.events = validateEvents(src.events);
  } catch (e) {
    notes.push(`события: ${e.message}`);
  }
  for (const v of (Array.isArray(src.views) ? src.views : []).slice(0, LIMITS.views)) {
    try {
      out.views.push(validateView(v));
    } catch (e) {
      notes.push(`график ${v?.id || '?'}: ${e.message}`);
    }
  }
  return { config: out, notes, migrated: false };
}

// Правка: action + configData → новая конфигурация (исходная не меняется)
function applyAction(config, action, data = {}) {
  const c = JSON.parse(JSON.stringify(config));
  switch (action) {
    case 'param': {
      const p = validateParam(data);
      const id = paramId(p.room, p.item);
      if (!c.params[id] && Object.keys(c.params).length >= LIMITS.params) {
        throw configError('LIMIT', `Не больше ${LIMITS.params} параметров`);
      }
      c.params[id] = p;
      return { config: c, id };
    }
    case 'deleteParam': {
      const id = data.id || paramId(data.room, data.item);
      if (!c.params[id]) throw configError('NOT_FOUND', 'Параметр не записывается');
      delete c.params[id];
      return { config: c, id };
    }
    case 'regulator': {
      const id = String(data.id || '');
      if (!ID_RE.test(id) || RESERVED.includes(id)) throw configError('BAD_REGULATOR', 'Недопустимый id регулятора');
      if (data.enabled === false) delete c.regulators[id];
      else {
        if (!c.regulators[id] && Object.keys(c.regulators).length >= LIMITS.regulators) {
          throw configError('LIMIT', `Не больше ${LIMITS.regulators} регуляторов`);
        }
        c.regulators[id] = { enabled: true };
      }
      return { config: c, id };
    }
    case 'events': {
      c.events = validateEvents({ ...c.events, ...data });
      return { config: c, id: null };
    }
    case 'view': {
      const v = validateView(data);
      const i = c.views.findIndex((x) => x.id === v.id);
      if (i >= 0) c.views[i] = v;
      else {
        if (c.views.length >= LIMITS.views) throw configError('LIMIT', `Не больше ${LIMITS.views} графиков`);
        c.views.push(v);
      }
      return { config: c, id: v.id };
    }
    case 'deleteView': {
      const i = c.views.findIndex((x) => x.id === data.id);
      if (i < 0) throw configError('NOT_FOUND', 'График не найден');
      c.views.splice(i, 1);
      return { config: c, id: data.id };
    }
    default:
      throw configError('BAD_ACTION', `Неизвестное действие: ${action} (param | deleteParam | regulator | events | view | deleteView)`);
  }
}

module.exports = {
  normalize, migrateLegacy, isLegacy, applyAction, validateParam, validateView, validateEvents,
  emptyConfig, paramId, setpointKeyOf, EVENT_TYPES, AGGS, PERIODS, LIMITS,
};
