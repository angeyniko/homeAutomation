// services/regulatorEngine.js
// Регуляторы: разбор и расчёт — чистые функции, без состояния и ввода-вывода (docs/regulators.md).
//
//   compile(raw, catalog)       — файл регуляторов → ссылки на точки разрешены по каталогу сервера
//   aggregate(...)              — измерение: свёртка нескольких датчиков (avg, min, max, median)
//   effectiveSetpoint(...)      — уставка пользователя + смещение периода суток + смещения режимов
//   seasonOf(...), allowedBy()  — сезон объекта и какие каналы он разрешает
//   nextDemand(...)             — нагрев / охлаждение / в зоне с гистерезисом deadband
//   targetOutput(...)           — уставка устройства: follow, shift, pi
'use strict';

const SCN = require('./scenarioEngine.js');

const DEFAULT_SETTINGS = {
  tzOffsetMin: 180, manualOverrideSec: 3600, maxCommandsPerMin: 6, season: 'winter', seasonAuto: null, periods: [],
};
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const num = (v) => (isNum(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null));
const round = (v, step) => Number((Math.round(v / step) * step).toFixed(3));
const minutesOf = (s) => {
  const m = /^(\d{2}):(\d{2})$/.exec(String(s));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

// ── Разбор ──────────────────────────────────────────────────────────────
function compileChannel(ch, catalog, errs, name) {
  if (!ch) return null;
  const out = { switchKey: null, target: null, mode: null };
  if (ch.switch) out.switchKey = SCN.resolveRef(ch.switch, catalog, errs, `${name}: вкл/выкл`, { writable: true });
  if (ch.target) {
    const key = SCN.resolveRef(ch.target.point, catalog, errs, `${name}: уставка устройства`, { writable: true });
    out.target = { ...ch.target, key };
  }
  if (ch.mode) {
    const key = SCN.resolveRef(ch.mode.point, catalog, errs, `${name}: режим устройства`, { writable: true });
    out.mode = { key, value: ch.mode.value };
  }
  return out;
}

function compileRegulator(id, raw, catalog, settings) {
  const errs = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['регулятор — объект'] };
  const measureKeys = (raw.measure?.points || []).map((p, i) => SCN.resolveRef(p, catalog, errs, `датчик ${i + 1}`));
  let setpointKey = null;
  if (raw.setpoint?.point) setpointKey = SCN.resolveRef(raw.setpoint.point, catalog, errs, 'уставка');
  else if (!isNum(raw.setpoint?.value)) errs.push('нет уставки: точка или число');
  const heat = compileChannel(raw.heat, catalog, errs, 'нагрев');
  const cool = compileChannel(raw.cool, catalog, errs, 'охлаждение');
  if (!heat && !cool) errs.push('нет каналов: нужен нагрев или охлаждение');
  const targets = [];
  for (const ch of [heat, cool]) {
    if (!ch) continue;
    for (const k of [ch.switchKey, ch.target?.key, ch.mode?.key]) if (k && !targets.includes(k)) targets.push(k);
  }
  const inputs = [setpointKey, ...Object.keys(raw.offsets?.modes || {}).map(SCN.modeKey)].filter(Boolean);
  if (settings.season === 'auto' && settings.seasonAutoKey) inputs.push(settings.seasonAutoKey);
  const reg = {
    id: String(id),
    title: String(raw.title || id).slice(0, 100),
    room: raw.room,
    kind: raw.kind || 'temperature',
    enabled: raw.enabled !== false,
    mode: raw.mode === 'test' ? 'test' : 'active',
    priority: Number.isInteger(raw.priority) ? raw.priority : 60,
    measure: {
      keys: measureKeys.filter(Boolean),
      aggregate: raw.measure?.aggregate || 'avg',
      staleSec: isNum(raw.measure?.staleSec) ? raw.measure.staleSec : 1800,
      minValid: Number.isInteger(raw.measure?.minValid) ? raw.measure.minValid : 1,
    },
    setpointKey,
    setpointValue: isNum(raw.setpoint?.value) ? raw.setpoint.value : null,
    limits: raw.limits || {},
    offsets: { periods: raw.offsets?.periods || {}, modes: raw.offsets?.modes || {} },
    deadband: isNum(raw.deadband) ? raw.deadband : 0.3,
    periodSec: isNum(raw.periodSec) ? raw.periodSec : 60,
    season: raw.season || 'object',
    heat,
    cool,
    onNoData: raw.onNoData === 'off' ? 'off' : 'hold',
    opt: {
      minOnSec: raw.options?.minOnSec || 0,
      minOffSec: raw.options?.minOffSec || 0,
      repeatSec: raw.options?.repeatSec || 0,
      overrideSec: isNum(raw.options?.manualOverrideSec) ? raw.options.manualOverrideSec : settings.manualOverrideSec,
    },
    targets,
    inputs: [...new Set(inputs)],
  };
  return errs.length ? { ok: false, errors: errs } : { ok: true, reg };
}

function compile(raw, catalog) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const settings = { ...DEFAULT_SETTINGS, ...(src.settings || {}) };
  const errs = [];
  if (settings.seasonAuto?.point) {
    settings.seasonAutoKey = SCN.resolveRef(settings.seasonAuto.point, catalog, errs, 'сезон: датчик улицы');
  }
  const list = [];
  const invalid = Object.create(null);
  const raws = Object.create(null);
  if (errs.length) invalid['*'] = errs;
  for (const [id, def] of Object.entries(src.regulators && typeof src.regulators === 'object' ? src.regulators : {})) {
    raws[id] = JSON.stringify(def);
    const r = compileRegulator(id, def, catalog, settings);
    if (r.ok) list.push(r.reg);
    else invalid[id] = r.errors;
  }
  // Точку устройства держит один регулятор: второй с той же точкой — ошибка
  const owner = {};
  for (const reg of [...list]) {
    const clash = reg.targets.find((k) => owner[k]);
    if (clash) {
      invalid[reg.id] = [`точка ${clash.split('|').slice(1).join('/')} уже управляется регулятором ${owner[clash]}`];
      list.splice(list.indexOf(reg), 1);
      continue;
    }
    for (const k of reg.targets) owner[k] = reg.id;
  }
  list.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  return { settings, list, invalid, raws };
}

// ── Расчёт ──────────────────────────────────────────────────────────────
// Измерение: учитываются только свежие (не старше staleSec) числовые значения
function aggregate(values, keys, now, { staleSec = 1800, how = 'avg' } = {}) {
  const list = [];
  for (const k of keys) {
    const v = values[k];
    const n = v ? num(v.value) : null;
    if (n === null || now - v.ts > staleSec * 1000) continue;
    list.push(n);
  }
  if (!list.length) return { value: null, used: 0, total: keys.length };
  let value;
  if (how === 'min') value = Math.min(...list);
  else if (how === 'max') value = Math.max(...list);
  else if (how === 'median') {
    const s = [...list].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    value = s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  } else value = list.reduce((a, b) => a + b, 0) / list.length;
  return { value: Number(value.toFixed(2)), used: list.length, total: keys.length };
}

// Период суток в местное время; первый подходящий из списка
function periodAt(periods, now, tzOffsetMin) {
  const t = SCN.local(now, tzOffsetMin).minutes;
  for (const p of periods || []) {
    const from = minutesOf(p.from);
    const to = minutesOf(p.to);
    if (from === null || to === null) continue;
    if (from < to ? (t >= from && t < to) : (t >= from || t < to)) return p;
  }
  return null;
}

// → { base, value, period, parts: [{ what, delta }] } | null (нет уставки)
function effectiveSetpoint(reg, values, now, settings) {
  const base = reg.setpointKey ? num(values[reg.setpointKey]?.value) : reg.setpointValue;
  if (base === null || base === undefined) return null;
  const parts = [];
  const period = periodAt(settings.periods, now, settings.tzOffsetMin);
  if (period && isNum(reg.offsets.periods[period.id]) && reg.offsets.periods[period.id] !== 0) {
    parts.push({ what: period.title, delta: reg.offsets.periods[period.id] });
  }
  for (const [mode, delta] of Object.entries(reg.offsets.modes)) {
    if (values[SCN.modeKey(mode)]?.value === true && delta !== 0) parts.push({ what: `режим ${mode}`, delta });
  }
  let value = base + parts.reduce((a, p) => a + p.delta, 0);
  if (isNum(reg.limits.min)) value = Math.max(value, reg.limits.min);
  if (isNum(reg.limits.max)) value = Math.min(value, reg.limits.max);
  return { base, value: Number(value.toFixed(2)), period: period ? period.id : null, parts };
}

// Сезон объекта: задан или «авто» по датчику улицы (нет данных — межсезонье)
function seasonOf(settings, values, now) {
  if (settings.season !== 'auto') return settings.season || 'winter';
  const v = settings.seasonAutoKey ? values[settings.seasonAutoKey] : null;
  const t = v && now - v.ts <= 3 * 3600 * 1000 ? num(v.value) : null;
  if (t === null) return 'transition';
  const { heatBelow = 12, coolAbove = 20 } = settings.seasonAuto || {};
  if (t < heatBelow) return 'winter';
  if (t > coolAbove) return 'summer';
  return 'transition';
}

function allowedBy(season) {
  return { heat: season === 'winter' || season === 'transition', cool: season === 'summer' || season === 'transition' };
}

// Гистерезис: нагрев включается при измерении ≤ уставка − deadband и выключается при ≥ уставка +
// deadband; охлаждение — зеркально. Между порогами состояние держится.
function nextDemand(prev, measured, sp, deadband, allowed) {
  if (prev === 'heat') return allowed.heat && measured < sp + deadband ? 'heat' : 'idle';
  if (prev === 'cool') return allowed.cool && measured > sp - deadband ? 'cool' : 'idle';
  if (allowed.heat && measured <= sp - deadband) return 'heat';
  if (allowed.cool && measured >= sp + deadband) return 'cool';
  return 'idle';
}

// Уставка устройства. sign: +1 нагрев, −1 охлаждение (отклонение err = уставка − измерение).
//   follow — действующая уставка;
//   shift  — уставка + gain·err: термостат у батареи «не видит» комнату, сдвигаем ему уставку на
//            отклонение среднего по комнате; в пределах deadband — прежнее значение;
//   pi     — уставка + gain·(err + ∫err·dt / Ti), интеграл не выходит за min..max (anti-windup).
// Итог: в пределах min..max, изменение за раз не больше maxStep, кратно step.
function targetOutput(target, { sp, measured, deadband, prev, dtSec, mem }) {
  const err = sp - measured;
  let out;
  if (target.algorithm === 'shift') {
    out = Math.abs(err) < deadband && isNum(prev) ? prev : sp + target.gain * err;
  } else if (target.algorithm === 'pi') {
    const ti = target.integralMin * 60;
    const next = (mem.i || 0) + (isNum(dtSec) && dtSec > 0 ? (err * Math.min(dtSec, 600)) / ti : 0);
    const raw = sp + target.gain * (err + next);
    // anti-windup: интеграл копится, только пока выход не упёрся в предел
    if ((raw < target.max || err < 0) && (raw > target.min || err > 0)) mem.i = next;
    out = sp + target.gain * (err + (mem.i || 0));
  } else {
    out = sp;
  }
  out = Math.min(target.max, Math.max(target.min, out));
  if (isNum(prev) && target.algorithm !== 'follow') {
    out = Math.min(prev + target.maxStep, Math.max(prev - target.maxStep, out));
  }
  return round(out, target.step);
}

// Состояние регулятора одной строкой (как в приложении, client/src/utils/regulatorModel.js describeState):
// «21,4 °C → 20 (22 −2 Ночь) · нагрев». Для Telegram /info.
const UNITS = { temperature: '°C', humidity: '%', other: '' };
// Влажность: «нагрев» — увлажнение, «охлаждение» — осушение или вентиляция
const DEMAND_TEXT = {
  temperature: { heat: 'нагрев', cool: 'охлаждение', idle: 'в зоне' },
  humidity: { heat: 'увлажнение', cool: 'осушение', idle: 'в зоне' },
};
const demandText = (demand, kind) => (DEMAND_TEXT[kind] || DEMAND_TEXT.temperature)[demand] || demand;
const fmt = (v) => (isNum(v) ? String(Number(v.toFixed(2))).replace('.', ',') : '—');
const signed = (v) => `${v > 0 ? '+' : '−'}${fmt(Math.abs(v))}`;

function describeState(st) {
  if (!st) return { line: 'нет данных о работе', problem: false };
  if (!st.enabled) return { line: 'выключен', problem: false };
  if (st.noData) {
    return { line: st.setpoint ? `нет данных датчиков (свежих ${st.used} из ${st.total})` : 'нет уставки', problem: true };
  }
  const unit = UNITS[st.kind] ?? UNITS.temperature;
  const sp = st.setpoint;
  const parts = sp?.parts?.length ? ` (${fmt(sp.base)}${sp.parts.map((p) => ` ${signed(p.delta)} ${p.what}`).join('')})` : '';
  const measured = isNum(st.measured) ? `${fmt(st.measured)}${unit ? ` ${unit}` : ''}` : '—';
  const target = sp ? `${fmt(sp.value)}${parts}` : '—';
  return {
    line: `${measured} → ${target} · ${demandText(st.demand, st.kind)}${st.mode === 'test' ? ' (тест)' : ''}`,
    problem: false,
  };
}

module.exports = {
  describeState,
  demandText,
  compile, compileRegulator, aggregate, periodAt, effectiveSetpoint, seasonOf, allowedBy, nextDemand, targetOutput,
  DEFAULT_SETTINGS,
};
