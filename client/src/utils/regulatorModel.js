// src/utils/regulatorModel.js
// Регуляторы (docs/regulators.md): чистые функции для списка и редактора.
//   TEMPLATES, fromTemplate — заготовки: реле нагрева, термостат, кондиционер, отопление + кондиционер,
//                             вытяжка по влажности, увлажнитель
//   channelsFor, demandText — названия каналов и состояний по виду (влажность: увлажнение / осушение)
//   toEditor / fromEditor   — регулятор сервера ↔ черновик редактора
//   validateDraft           — проверка перед отправкой (полная — на сервере)
//   describeRegulator       — что делает регулятор, по-русски
//   describeState           — состояние с сервера (get/scenariosState): «21,4 °C → 22 (ночь −2) · нагрев»
//
// Формат совпадает с сервером (services/regulatorStore.js).
import { refOf, refKey, findPoint, pointName, writable } from './scenarioModel';
import { MODE_IDS, modeById } from './modes';

export const DEFAULT_SETTINGS = {
  tzOffsetMin: 180,
  manualOverrideSec: 3600,
  maxCommandsPerMin: 6,
  season: 'winter',
  seasonAuto: null,
  periods: [
    { id: 'night', title: 'Ночь', from: '23:00', to: '06:00' },
    { id: 'morning', title: 'Утро', from: '06:00', to: '09:00' },
    { id: 'evening', title: 'Вечер', from: '18:00', to: '23:00' },
  ],
};

export const SEASONS = [
  { value: 'winter', label: 'Зима', hint: 'только нагрев' },
  { value: 'summer', label: 'Лето', hint: 'только охлаждение' },
  { value: 'transition', label: 'Межсезонье', hint: 'нагрев и охлаждение' },
  { value: 'off', label: 'Выключено', hint: 'регуляторы ничего не включают' },
];
export const SEASON_AUTO = { value: 'auto', label: 'Авто', hint: 'по датчику улицы' };
export const KINDS = [
  { value: 'temperature', label: 'Температура', unit: '°C' },
  { value: 'humidity', label: 'Влажность', unit: '%' },
  { value: 'other', label: 'Другое', unit: '' },
];
export const AGGREGATES = [
  { value: 'avg', label: 'среднее' },
  { value: 'min', label: 'минимум' },
  { value: 'max', label: 'максимум' },
  { value: 'median', label: 'медиана' },
];
export const ALGORITHMS = [
  { value: 'follow', label: 'Передать уставку', hint: 'устройство регулирует само по своему датчику (кондиционер, термостат в комнате)' },
  { value: 'shift', label: 'Сдвиг по отклонению', hint: 'термостат у батареи: его уставка сдвигается на отклонение комнаты от уставки' },
  { value: 'pi', label: 'ПИ-регулятор', hint: 'плавно: сдвиг на отклонение плюс накопленная ошибка' },
];
export const CHANNELS = [
  { key: 'heat', title: 'Нагрев', on: 'нагрев' },
  { key: 'cool', title: 'Охлаждение', on: 'охлаждение' },
];
export const DEMAND_TEXT = { heat: 'нагрев', cool: 'охлаждение', idle: 'в зоне' };
// Влажность: «нагрев» — увлажнение (ниже уставки), «охлаждение» — осушение или вентиляция (выше уставки)
const HUMIDITY_CHANNELS = [
  { key: 'heat', title: 'Увлажнение', on: 'увлажнение' },
  { key: 'cool', title: 'Осушение / вентиляция', on: 'осушение' },
];
const HUMIDITY_DEMAND = { heat: 'увлажнение', cool: 'осушение', idle: 'в зоне' };
export const channelsFor = (kind) => (kind === 'humidity' ? HUMIDITY_CHANNELS : CHANNELS);
export const demandText = (demand, kind) => ((kind === 'humidity' ? HUMIDITY_DEMAND : DEMAND_TEXT)[demand] || demand);
export const SEASON_TEXT = { winter: 'зима', summer: 'лето', transition: 'межсезонье', off: 'выключено' };
export const TARGET_DEFAULTS = { algorithm: 'follow', min: 5, max: 35, step: 0.5, gain: 1, integralMin: 30, maxStep: 2 };

const clone = (x) => JSON.parse(JSON.stringify(x));
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const fmt = (v) => (isNum(v) ? String(Number(v.toFixed(2))).replace('.', ',') : '—');
const signed = (v) => `${v > 0 ? '+' : '−'}${fmt(Math.abs(v))}`;
export const unitOf = (kind) => (KINDS.find((k) => k.value === kind) || KINDS[0]).unit;

export function newId() {
  return `rg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

// ── Точки ────────────────────────────────────────────────────────────────
export const isNumPoint = (p) => p.type === 'num';
export const sensorsOf = (options) => options.filter((p) => p.section === 'sensors' && isNumPoint(p));
export const setpointsOf = (options) => options.filter((p) => p.section === 'setpoints' && isNumPoint(p));
export const switchesOf = (options) => options.filter((p) => writable(p) && p.type === 'bool');
export const targetsOf = (options) => options.filter((p) => writable(p) && isNumPoint(p));
export const modePointsOf = (options) => options.filter(writable);

const byPrefix = (list, re) => list.filter((p) => re.test(p.item));
const pairSetpoint = (options, room) => setpointsOf(options).find((p) => p.room === room && /^sTemp/.test(p.item))
  || setpointsOf(options).find((p) => p.room === room) || null;

// ── Шаблоны ──────────────────────────────────────────────────────────────
export function emptyRegulator(room = '') {
  return {
    id: newId(), title: '', description: '', room, kind: 'temperature', enabled: true, mode: 'test', priority: 60,
    measure: { points: [], aggregate: 'avg', staleSec: 1800, minValid: 1 },
    setpoint: { point: { room: '', item: '' } },
    limits: {}, offsets: { periods: {}, modes: {} },
    deadband: 0.3, periodSec: 60, season: 'object',
    heat: null, cool: null, onNoData: 'hold', options: {},
  };
}

const channel = (over = {}) => ({ switch: null, target: null, mode: null, ...over });

export const TEMPLATES = [
  { key: 'relay', title: 'Радиатор или тёплый пол через реле', hint: 'датчики комнаты → реле нагрева с гистерезисом' },
  { key: 'thermostat', title: 'Термостат на батарее', hint: 'уставка термостата сдвигается на отклонение комнаты (как manageTemperature)' },
  { key: 'ac', title: 'Кондиционер', hint: 'летом: питание, режим «холод» и уставка кондиционера' },
  { key: 'both', title: 'Отопление и кондиционер', hint: 'зимой нагрев, летом охлаждение, в межсезонье — что нужно' },
  { key: 'exhaust', title: 'Вытяжка по влажности', hint: 'ванная, санузел: вентилятор включается выше уставки влажности' },
  { key: 'humidifier', title: 'Увлажнитель', hint: 'зимой в сухой комнате: увлажнитель включается ниже уставки' },
  { key: 'empty', title: 'С нуля', hint: 'всё настроить самому' },
];

// Шаблон + точки конфигурации: первая комната с датчиком температуры, её уставка и выходы
export function fromTemplate(key, options = []) {
  if (key === 'exhaust' || key === 'humidifier') return humidityTemplate(key, options);
  const temps = byPrefix(sensorsOf(options), /^dTemp/);
  const room = temps[0]?.room || options[0]?.room || '';
  const reg = emptyRegulator(room);
  reg.measure.points = temps.filter((p) => p.room === room).slice(0, 4).map(refOf);
  const sp = pairSetpoint(options, room);
  if (sp) reg.setpoint = { point: refOf(sp) };
  else reg.setpoint = { value: 21 };
  const sw = switchesOf(options).find((p) => p.room === room) || switchesOf(options)[0];
  const target = targetsOf(options).find((p) => p.room === room && (!sp || p.key !== sp.key)) || null;
  const t = TEMPLATES.find((x) => x.key === key) || TEMPLATES[TEMPLATES.length - 1];
  reg.title = t.key === 'empty' ? '' : `${t.title}${room ? ` — ${options.find((p) => p.room === room)?.roomTitle || room}` : ''}`.slice(0, 100);
  if (key === 'relay') reg.heat = channel({ switch: sw ? refOf(sw) : null });
  if (key === 'thermostat') {
    reg.heat = channel({ target: { ...TARGET_DEFAULTS, point: target ? refOf(target) : { room: '', item: '' }, algorithm: 'shift', min: 16, max: 28, maxStep: 3 } });
    reg.periodSec = 600;
    reg.deadband = 0.4;
  }
  if (key === 'ac') {
    reg.season = 'summer';
    reg.cool = channel({
      switch: sw ? refOf(sw) : null,
      target: { ...TARGET_DEFAULTS, point: target ? refOf(target) : { room: '', item: '' }, min: 16, max: 30, step: 1 },
      mode: null,
    });
  }
  if (key === 'both') {
    reg.heat = channel({ switch: sw ? refOf(sw) : null });
    reg.cool = channel({ target: { ...TARGET_DEFAULTS, point: target ? refOf(target) : { room: '', item: '' }, min: 16, max: 30, step: 1 } });
  }
  if (key === 'empty') reg.heat = channel();
  return reg;
}

// Влажность: первая комната с датчиком влажности, уставка числом, выключатель этой комнаты.
// Сезон не ограничивает (межсезонье): вытяжка нужна и зимой, увлажнитель — и летом.
function humidityTemplate(key, options) {
  const hums = byPrefix(sensorsOf(options), /^dHum/);
  const room = hums[0]?.room || options[0]?.room || '';
  const reg = emptyRegulator(room);
  const t = TEMPLATES.find((x) => x.key === key);
  reg.title = `${t.title}${room ? ` — ${options.find((p) => p.room === room)?.roomTitle || room}` : ''}`.slice(0, 100);
  reg.kind = 'humidity';
  reg.measure.points = hums.filter((p) => p.room === room).slice(0, 4).map(refOf);
  reg.season = 'transition';
  reg.deadband = 5;
  reg.limits = { min: 30, max: 80 };
  const sw = switchesOf(options).find((p) => p.room === room) || switchesOf(options)[0];
  const ch = channel({ switch: sw ? refOf(sw) : null });
  if (key === 'exhaust') {
    reg.setpoint = { value: 60 };
    reg.cool = ch;
    reg.options = { minOnSec: 300, minOffSec: 120 };
  } else {
    reg.setpoint = { value: 45 };
    reg.heat = ch;
    reg.options = { minOnSec: 300, minOffSec: 300 };
  }
  return reg;
}

// ── Черновик ↔ сервер ────────────────────────────────────────────────────
// Черновик: каналы всегда объекты { enabled, switch, target, mode }, уставка — { kind: 'point' | 'value' }
export function toEditor(reg) {
  const r = clone({ ...emptyRegulator(reg.room || ''), ...reg });
  const ch = (c) => ({
    enabled: !!c,
    switch: c?.switch ? { ...c.switch } : null,
    target: c?.target ? { ...TARGET_DEFAULTS, ...c.target } : null,
    mode: c?.mode ? { ...c.mode } : null,
  });
  return {
    ...r,
    setpointKind: r.setpoint && r.setpoint.point ? 'point' : 'value',
    setpointPoint: r.setpoint?.point ? { ...r.setpoint.point } : { room: '', item: '' },
    setpointValue: isNum(r.setpoint?.value) ? r.setpoint.value : 21,
    heat: ch(reg.heat),
    cool: ch(reg.cool),
    offsets: { periods: { ...(r.offsets?.periods || {}) }, modes: { ...(r.offsets?.modes || {}) } },
    limits: { ...(r.limits || {}) },
    options: { ...(r.options || {}) },
  };
}

const cleanRef = (ref) => (ref && ref.room && ref.item ? { room: ref.room, item: ref.item } : undefined);
const dropEmpty = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));

function channelOut(c) {
  if (!c || !c.enabled) return null;
  const out = {};
  if (cleanRef(c.switch)) out.switch = cleanRef(c.switch);
  if (c.target && cleanRef(c.target.point)) {
    const t = c.target;
    out.target = dropEmpty({
      point: cleanRef(t.point), algorithm: t.algorithm, min: t.min, max: t.max, step: t.step, gain: t.gain,
      integralMin: t.algorithm === 'pi' ? t.integralMin : undefined, maxStep: t.maxStep,
    });
  }
  if (c.mode && cleanRef(c.mode.point) && c.mode.value !== '' && c.mode.value !== undefined) {
    out.mode = { point: cleanRef(c.mode.point), value: c.mode.value };
  }
  return out;
}

export function fromEditor(d) {
  const nums = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => isNum(v) && v !== 0));
  return {
    id: d.id,
    title: String(d.title || '').trim(),
    description: String(d.description || '').trim(),
    room: d.room,
    kind: d.kind,
    enabled: d.enabled !== false,
    mode: d.mode === 'active' ? 'active' : 'test',
    priority: d.priority,
    measure: {
      points: (d.measure.points || []).map(cleanRef).filter(Boolean),
      aggregate: d.measure.aggregate,
      staleSec: d.measure.staleSec,
      minValid: d.measure.minValid,
    },
    setpoint: d.setpointKind === 'point' ? { point: cleanRef(d.setpointPoint) || { room: '', item: '' } } : { value: d.setpointValue },
    limits: dropEmpty({ min: isNum(d.limits.min) ? d.limits.min : undefined, max: isNum(d.limits.max) ? d.limits.max : undefined }),
    offsets: { periods: nums(d.offsets.periods), modes: nums(d.offsets.modes) },
    deadband: d.deadband,
    periodSec: d.periodSec,
    season: d.season,
    heat: channelOut(d.heat),
    cool: channelOut(d.cool),
    onNoData: d.onNoData,
    options: dropEmpty(d.options || {}),
  };
}

// '' — всё в порядке; иначе текст ошибки
export function validateDraft(d) {
  if (!String(d.title || '').trim()) return 'Введите название';
  if (!d.room) return 'Выберите комнату';
  const pts = (d.measure.points || []).filter((p) => cleanRef(p));
  if (!pts.length) return 'Выберите хотя бы один датчик';
  if (pts.length !== (d.measure.points || []).length) return 'У датчика не выбран параметр';
  if (new Set(pts.map(refKey)).size !== pts.length) return 'Датчик выбран дважды';
  if (d.measure.minValid > pts.length) return 'Датчиков с данными нужно больше, чем выбрано';
  if (d.setpointKind === 'point' && !cleanRef(d.setpointPoint)) return 'Выберите уставку';
  if (d.setpointKind === 'value' && !isNum(d.setpointValue)) return 'Введите уставку числом';
  if (isNum(d.limits.min) && isNum(d.limits.max) && d.limits.min >= d.limits.max) return 'Пределы уставки: «от» меньше «до»';
  if (!isNum(d.deadband) || d.deadband < 0 || d.deadband > 10) return 'Зона нечувствительности — число от 0 до 10';
  if (!isNum(d.periodSec) || d.periodSec < 10) return 'Период расчёта — не меньше 10 секунд';
  const on = channelsFor(d.kind).filter((c) => d[c.key].enabled);
  if (!on.length) return d.kind === 'humidity' ? 'Включите увлажнение или осушение' : 'Включите нагрев или охлаждение';
  for (const c of on) {
    const ch = d[c.key];
    const hasSwitch = !!cleanRef(ch.switch);
    const hasTarget = !!(ch.target && cleanRef(ch.target.point));
    if (!hasSwitch && !hasTarget) return `${c.title}: выберите выключатель или уставку устройства`;
    if (ch.switch && !hasSwitch) return `${c.title}: выберите выключатель`;
    if (ch.target && !hasTarget) return `${c.title}: выберите уставку устройства`;
    if (hasTarget && !(ch.target.min < ch.target.max)) return `${c.title}: уставка устройства — «от» меньше «до»`;
    if (ch.mode && cleanRef(ch.mode.point) && (ch.mode.value === '' || ch.mode.value === undefined)) return `${c.title}: введите значение режима устройства`;
  }
  return '';
}

// ── Текст ────────────────────────────────────────────────────────────────
export function describeRegulator(reg, options = [], settings = DEFAULT_SETTINGS) {
  const unit = unitOf(reg.kind);
  const lines = [];
  const pts = (reg.measure?.points || []).map((p) => pointName(options, p));
  const agg = (AGGREGATES.find((a) => a.value === reg.measure?.aggregate) || AGGREGATES[0]).label;
  lines.push(pts.length > 1 ? `Измеряет ${agg} по ${pts.length} датчикам: ${pts.join(', ')}` : `Измеряет: ${pts[0] || '—'}`);
  const sp = reg.setpoint?.point ? pointName(options, reg.setpoint.point) : `${fmt(reg.setpoint?.value)} ${unit}`;
  const offs = [];
  for (const p of settings.periods || []) {
    const v = reg.offsets?.periods?.[p.id];
    if (isNum(v) && v !== 0) offs.push(`${p.title.toLowerCase()} ${signed(v)}`);
  }
  for (const id of MODE_IDS) {
    const v = reg.offsets?.modes?.[id];
    if (isNum(v) && v !== 0) offs.push(`${modeById(id)?.title || id} ${signed(v)}`);
  }
  lines.push(`Поддерживает: ${sp} ± ${fmt(reg.deadband ?? 0.3)}${offs.length ? ` (${offs.join(', ')})` : ''}`);
  for (const c of channelsFor(reg.kind)) {
    const ch = reg[c.key];
    if (!ch) continue;
    const parts = [];
    if (ch.switch) parts.push(`включает ${pointName(options, ch.switch)}`);
    if (ch.target) {
      const alg = (ALGORITHMS.find((a) => a.value === ch.target.algorithm) || ALGORITHMS[0]).label.toLowerCase();
      parts.push(`уставка ${pointName(options, ch.target.point)} (${alg}, ${fmt(ch.target.min)}…${fmt(ch.target.max)})`);
    }
    if (ch.mode) parts.push(`режим ${pointName(options, ch.mode.point)} = ${ch.mode.value}`);
    lines.push(`${c.title}: ${parts.join('; ') || '—'}`);
  }
  return lines;
}

// Состояние регулятора с сервера → { line, demand, problem }
export function describeState(st, kind = 'temperature') {
  if (!st) return { line: 'нет данных о работе', demand: null, problem: false };
  const unit = unitOf(kind);
  if (!st.enabled) return { line: 'выключен', demand: null, problem: false };
  if (st.noData) {
    return { line: st.setpoint ? `нет данных датчиков (свежих ${st.used} из ${st.total})` : 'нет уставки', demand: null, problem: true };
  }
  const sp = st.setpoint;
  const parts = sp && sp.parts && sp.parts.length
    ? ` (${fmt(sp.base)}${sp.parts.map((p) => ` ${signed(p.delta)} ${p.what}`).join('')})` : '';
  const measured = isNum(st.measured) ? `${fmt(st.measured)} ${unit}` : '—';
  const target = sp ? `${fmt(sp.value)}${parts}` : '—';
  return {
    line: `${measured} → ${target} · ${demandText(st.demand, kind)}${st.mode === 'test' ? ' (тест)' : ''}`,
    demand: st.demand,
    problem: false,
  };
}

export { findPoint };
