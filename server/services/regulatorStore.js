// services/regulatorStore.js
// Регуляторы на диске: <DATA_DIR>/<dID>_regulators.json
//   { settings: { tzOffsetMin, manualOverrideSec, maxCommandsPerMin, season, seasonAuto, periods },
//     regulators: { "<id>": регулятор } }
//
// Регулятор поддерживает параметр комнаты (температура, влажность…) по уставке: измеряет (среднее
// нескольких датчиков), считает действующую уставку (уставка пользователя + смещения по периоду
// суток и режимам) и управляет устройствами — каналы «нагрев» и «охлаждение». Выполняет сервер
// (regulatorRunner.js в automationService). Формат и алгоритмы — docs/regulators.md.
'use strict';

const Joi = require('joi');
const { readFileIfExists, writeFileSafely, resolveConfigPath } = require('./configStore');
const { MODE_IDS } = require('./modeStore');

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NAME_RE = /^[^\s|]{1,64}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const REQUESTS = ['sensors', 'system', 'setpoints'];
const SEASONS = ['winter', 'summer', 'transition', 'off'];
const LIMITS = { regulators: 50, measure: 8, periods: 8, sec: 7 * 86400 };
const RESERVED = Object.getOwnPropertyNames(Object.prototype);

const DEFAULT_PERIODS = [
  { id: 'night', title: 'Ночь', from: '23:00', to: '06:00' },
  { id: 'morning', title: 'Утро', from: '06:00', to: '09:00' },
  { id: 'evening', title: 'Вечер', from: '18:00', to: '23:00' },
];

function storeError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// ── Схема ───────────────────────────────────────────────────────────────
const sec = Joi.number().min(0).max(LIMITS.sec);
const literal = Joi.alternatives(Joi.number(), Joi.boolean(), Joi.string().max(64));
const ref = Joi.object({
  room: Joi.string().pattern(NAME_RE).required(),
  item: Joi.string().pattern(NAME_RE).required(),
  request: Joi.string().valid(...REQUESTS),
});

// Канал: чем регулятор нагревает или охлаждает. switch — вкл/выкл (реле, питание кондиционера),
// target — уставка устройства (термостат, кондиционер), mode — режим устройства при включении канала
const channelSchema = Joi.object({
  switch: ref,
  target: Joi.object({
    point: ref.required(),
    // follow — передать действующую уставку; shift — сдвинуть на отклонение комнаты (термостат со
    // своим датчиком у батареи); pi — пропорционально-интегральный
    algorithm: Joi.string().valid('follow', 'shift', 'pi').default('follow'),
    min: Joi.number().default(5),
    max: Joi.number().default(35),
    step: Joi.number().min(0.1).max(10).default(0.5),
    gain: Joi.number().min(0.1).max(10).default(1),
    integralMin: Joi.number().min(1).max(1440).default(30), // pi: время интегрирования, мин
    maxStep: Joi.number().min(0.1).max(30).default(2),
  }),
  mode: Joi.object({ point: ref.required(), value: literal.required() }),
}).or('switch', 'target');

const regulatorSchema = Joi.object({
  id: Joi.string().pattern(ID_RE).invalid(...RESERVED).required(),
  title: Joi.string().trim().min(1).max(100).required(),
  description: Joi.string().trim().max(500).allow('').default(''),
  room: Joi.string().pattern(NAME_RE).required(),
  kind: Joi.string().valid('temperature', 'humidity', 'other').default('temperature'),
  enabled: Joi.boolean().default(true),
  mode: Joi.string().valid('active', 'test').default('active'),
  priority: Joi.number().integer().min(0).max(100).default(60),
  measure: Joi.object({
    points: Joi.array().items(ref).min(1).max(LIMITS.measure).required(),
    aggregate: Joi.string().valid('avg', 'min', 'max', 'median').default('avg'),
    staleSec: Joi.number().min(60).max(86400).default(1800),
    minValid: Joi.number().integer().min(1).max(LIMITS.measure).default(1),
  }).required(),
  setpoint: Joi.object({ point: ref, value: Joi.number() }).xor('point', 'value').required(),
  limits: Joi.object({ min: Joi.number(), max: Joi.number() }).default({}),
  offsets: Joi.object({
    periods: Joi.object().pattern(Joi.string().pattern(ID_RE), Joi.number().min(-20).max(20)).default({}),
    modes: Joi.object().pattern(Joi.string().valid(...MODE_IDS), Joi.number().min(-20).max(20)).default({}),
  }).default(),
  deadband: Joi.number().min(0).max(10).default(0.3),
  periodSec: Joi.number().min(10).max(3600).default(60),
  season: Joi.string().valid('object', ...SEASONS).default('object'),
  heat: channelSchema.allow(null).default(null),
  cool: channelSchema.allow(null).default(null),
  onNoData: Joi.string().valid('hold', 'off').default('hold'),
  options: Joi.object({
    minOnSec: sec.default(0),
    minOffSec: sec.default(0),
    repeatSec: Joi.alternatives(Joi.number().valid(0), Joi.number().min(60).max(LIMITS.sec)).default(0),
    manualOverrideSec: sec,
  }).default(),
}).prefs({ stripUnknown: true });

const periodSchema = Joi.object({
  id: Joi.string().pattern(ID_RE).required(),
  title: Joi.string().trim().min(1).max(40).required(),
  from: Joi.string().pattern(TIME_RE).required(),
  to: Joi.string().pattern(TIME_RE).required(),
});

const settingsSchema = Joi.object({
  tzOffsetMin: Joi.number().integer().min(-840).max(840).default(180),
  manualOverrideSec: sec.default(3600),
  maxCommandsPerMin: Joi.number().integer().min(1).max(60).default(6),
  season: Joi.string().valid('auto', ...SEASONS).default('winter'),
  // auto: зима, пока улица ниже heatBelow; лето — выше coolAbove; между — межсезонье
  seasonAuto: Joi.object({
    point: ref.required(),
    heatBelow: Joi.number().default(12),
    coolAbove: Joi.number().default(20),
  }).allow(null).default(null),
  periods: Joi.array().items(periodSchema).max(LIMITS.periods).default(DEFAULT_PERIODS),
}).prefs({ stripUnknown: true });

// ── Смысловые проверки ──────────────────────────────────────────────────
function checkChannel(ch, name, errs) {
  if (!ch || !ch.target) return;
  const t = ch.target;
  if (t.min >= t.max) errs.push(`${name}: уставка устройства — min меньше max`);
}

function validateRegulator(raw) {
  const { error, value } = regulatorSchema.validate(raw, { abortEarly: true });
  if (error) throw storeError('BAD_REGULATOR', `Неверный регулятор: ${error.message}`);
  const errs = [];
  if (!value.heat && !value.cool) errs.push('нет каналов: нужен нагрев или охлаждение');
  checkChannel(value.heat, 'нагрев', errs);
  checkChannel(value.cool, 'охлаждение', errs);
  if (value.measure.minValid > value.measure.points.length) errs.push('minValid больше числа датчиков');
  const { min, max } = value.limits;
  if (min !== undefined && max !== undefined && min >= max) errs.push('пределы уставки: min меньше max');
  if (value.options.minOnSec < 0) errs.push('minOnSec ≥ 0');
  if (errs.length) throw storeError('BAD_REGULATOR', `Неверный регулятор: ${errs.join('; ')}`);
  return value;
}

function validateSettings(raw) {
  const { error, value } = settingsSchema.validate(raw || {}, { abortEarly: true });
  if (error) throw storeError('BAD_REGULATOR', `Неверные настройки регуляторов: ${error.message}`);
  if (value.season === 'auto' && !value.seasonAuto) {
    throw storeError('BAD_REGULATOR', 'Сезон «авто» — нужен датчик улицы (seasonAuto.point)');
  }
  if (value.seasonAuto && value.seasonAuto.heatBelow > value.seasonAuto.coolAbove) {
    throw storeError('BAD_REGULATOR', 'Сезон «авто»: heatBelow не больше coolAbove');
  }
  const ids = value.periods.map((p) => p.id);
  if (new Set(ids).size !== ids.length) throw storeError('BAD_REGULATOR', 'Периоды суток: id повторяется');
  if (value.periods.some((p) => p.from === p.to)) throw storeError('BAD_REGULATOR', 'Периоды суток: начало и конец совпадают');
  return value;
}

// ── Хранилище ───────────────────────────────────────────────────────────
function createRegulatorStore({ now = Date.now } = {}) {
  const chains = new Map();

  function queue(dID, fn) {
    const prev = chains.get(dID) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    chains.set(dID, run);
    run.finally(() => { if (chains.get(dID) === run) chains.delete(dID); }).catch(() => {});
    return run;
  }

  async function read(dID) {
    const file = await readFileIfExists(dID, 'regulators');
    return file ? file.data : null;
  }

  async function modify(dID, change) {
    return queue(dID, async () => {
      const cur = (await read(dID)) || {};
      const data = {
        settings: validateSettings(cur.settings),
        regulators: { ...(cur.regulators || {}) },
      };
      const result = change(data);
      await writeFileSafely(resolveConfigPath(dID, 'regulators'), JSON.stringify(data, null, 2));
      return { ...result, data };
    });
  }

  const stamp = () => new Date(now()).toISOString();
  const has = (data, id) => Object.prototype.hasOwnProperty.call(data.regulators, id);

  async function save(dID, raw, actor, { mustExist = false, mustBeNew = false } = {}) {
    const reg = validateRegulator(raw);
    return modify(dID, (data) => {
      const prev = has(data, reg.id) ? data.regulators[reg.id] : null;
      if (mustExist && !prev) throw storeError('NOT_FOUND', 'Регулятор не найден');
      if (mustBeNew && prev) throw storeError('EXISTS', `Регулятор ${reg.id} уже есть`);
      if (!prev && Object.keys(data.regulators).length >= LIMITS.regulators) {
        throw storeError('LIMIT', `Не больше ${LIMITS.regulators} регуляторов`);
      }
      data.regulators[reg.id] = {
        ...reg,
        createdAt: prev?.createdAt || stamp(),
        updatedAt: stamp(),
        updatedBy: actor?.username || null,
      };
      return { id: reg.id, created: !prev };
    });
  }

  function remove(dID, id) {
    return modify(dID, (data) => {
      if (!has(data, id)) throw storeError('NOT_FOUND', 'Регулятор не найден');
      delete data.regulators[id];
      return { id };
    });
  }

  function setEnabled(dID, id, enabled, actor) {
    if (typeof enabled !== 'boolean') return Promise.reject(storeError('BAD_REGULATOR', 'enabled — true или false'));
    return modify(dID, (data) => {
      if (!has(data, id)) throw storeError('NOT_FOUND', 'Регулятор не найден');
      data.regulators[id] = { ...data.regulators[id], enabled, updatedAt: stamp(), updatedBy: actor?.username || null };
      return { id };
    });
  }

  async function saveSettings(dID, raw) {
    const settings = validateSettings(raw);
    return modify(dID, (data) => {
      data.settings = settings;
      return { id: null };
    });
  }

  return { read, save, remove, setEnabled, saveSettings };
}

module.exports = {
  createRegulatorStore, validateRegulator, validateSettings, LIMITS, SEASONS, DEFAULT_PERIODS,
};
