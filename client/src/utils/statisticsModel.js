// utils/statisticsModel.js
// Статистика (docs/statistics.md, сервер — services/statisticsService.js): чистые функции для экрана
// «Статистика», графика и настроек записи параметра.
//
// Ключ серии: параметр — 'комната|параметр' (room01|dTemp01), регулятор — 'reg|<id>|measured|setpoint|demand'.
// Время — секунды (как отдаёт сервер). Подписи времени — московское время (как в остальном приложении).

export const PERIODS = [
  { key: 'day', label: 'Сутки', sec: 86400 },
  { key: 'week', label: 'Неделя', sec: 7 * 86400 },
  { key: 'month', label: 'Месяц', sec: 31 * 86400 },
  { key: 'year', label: 'Год', sec: 366 * 86400 },
];

export const AGGS = [
  { value: 'avg', label: 'среднее' },
  { value: 'last', label: 'последнее' },
  { value: 'min', label: 'минимум' },
  { value: 'max', label: 'максимум' },
];

export const INTERVALS = [1, 5, 15, 30, 60, 180, 720, 1440];
export const HEARTBEATS = [0, 15, 30, 60, 180, 720, 1440];
export const MAX_SERIES = 8;

// Группы событий в настройках → типы событий в журнале
export const EVENT_GROUPS = [
  { key: 'notifications', type: 'notification', label: 'Уведомления', hint: 'срабатывание и сброс' },
  { key: 'scenarios', type: 'scenario', label: 'Сценарии', hint: 'сработал, отпустил, команды' },
  { key: 'regulators', type: 'regulator', label: 'Регуляторы', hint: 'нагрев / охлаждение, нет данных, сезон' },
  { key: 'modes', type: 'mode', label: 'Режимы', hint: 'Все дома, Охрана, Эко, Норма' },
  { key: 'commands', type: 'command', label: 'Ручные команды', hint: 'из приложения и Telegram' },
  { key: 'connection', type: 'connection', label: 'Связь', hint: 'Node-RED подключился / пропал' },
];
export const EVENT_TITLES = Object.fromEntries(EVENT_GROUPS.map((g) => [g.type, g.label]));

const SOURCE_TEXT = { app: 'приложение', telegram: 'Telegram', automation: 'автоматика', cli: 'консоль', nodered: 'Node-RED' };
const REG_PARTS = { measured: 'измерено', setpoint: 'уставка', demand: 'работа' };
const TZ_MS = 3 * 3600 * 1000;

export const RULE_DEFAULTS = {
  enabled: true, mode: 'change', threshold: 0.5, heartbeatMin: 60, intervalMin: 5, agg: 'avg', condition: null,
};

export const paramKey = (room, item) => `${room}|${item}`;
export const regulatorKeys = (id) => ['measured', 'setpoint', 'demand'].map((w) => `reg|${id}|${w}`);
export const isDemandKey = (key) => /^reg\|.+\|demand$/.test(key);

// Парная уставка параметра: dTemp01 → sTemp01 (как на карточке)
export function setpointKeyOf(item) {
  const num = (/(\d+)$/.exec(item) || [])[1] || '';
  return `s${String(item).slice(1).replace(/\d+$/, '')}${num}`;
}

export function minutesText(min) {
  if (!min) return 'нет';
  if (min % 1440 === 0) return min === 1440 ? 'сутки' : `${min / 1440} сут.`;
  if (min % 60 === 0) return `${min / 60} ч`;
  return `${min} мин`;
}

// «при изменении на 0,5 °C, иначе раз в 1 ч» · «раз в 5 мин (среднее)» · «, пока …»
export function describeRule(rule, unit = '') {
  if (!rule) return 'не записывается';
  const u = unit ? ` ${unit}` : '';
  let text;
  if (rule.mode === 'interval') {
    const agg = AGGS.find((a) => a.value === rule.agg)?.label || 'среднее';
    text = `раз в ${minutesText(rule.intervalMin)} (${agg})`;
  } else {
    text = rule.threshold > 0 ? `при изменении на ${String(rule.threshold).replace('.', ',')}${u}` : 'при любом изменении';
    if (rule.heartbeatMin > 0) text += `, без изменений — раз в ${minutesText(rule.heartbeatMin)}`;
  }
  if (rule.condition) text += ', по условию';
  if (rule.enabled === false) text += ' (выключено)';
  return text;
}

// Что можно показать на графике: записываемые параметры и регуляторы.
// points — pointOptions(config) из scenarioModel; regulators — { id: регулятор } из store/regulators
export function seriesOptions(statConfig, points = [], regulators = {}) {
  const list = [];
  const byKey = new Map(points.map((p) => [p.key, p]));
  for (const [key, rule] of Object.entries(statConfig?.params || {})) {
    const p = byKey.get(key);
    list.push({
      key, room: rule.room, roomTitle: p?.roomTitle || rule.room, kind: 'param',
      title: rule.title || p?.title || rule.item, unit: p?.unit || '', rule,
    });
  }
  for (const id of Object.keys(statConfig?.regulators || {})) {
    const reg = regulators[id];
    const roomTitle = points.find((p) => p.room === reg?.room)?.roomTitle || reg?.room || '';
    for (const key of regulatorKeys(id)) {
      const part = key.split('|')[2];
      list.push({
        key, room: reg?.room || '', roomTitle, kind: 'regulator', regulator: id,
        title: `${reg?.title || id}: ${REG_PARTS[part]}`, unit: part === 'demand' ? '' : (unitOfRegulator(reg, points)),
      });
    }
  }
  return list.sort((a, b) => a.roomTitle.localeCompare(b.roomTitle) || a.title.localeCompare(b.title));
}

function unitOfRegulator(reg, points) {
  const m = reg?.measure?.points?.[0] || reg?.measure?.[0];
  const p = m ? points.find((x) => x.room === m.room && x.item === m.item) : null;
  if (p?.unit) return p.unit;
  return reg?.kind === 'humidity' ? '%' : '°C';
}

// Комнаты → серии (для выбора на экране)
export function groupByRoom(options) {
  const groups = [];
  for (const o of options) {
    let g = groups.find((x) => x.room === o.room);
    if (!g) groups.push(g = { room: o.room, title: o.roomTitle || o.room || 'Без комнаты', items: [] });
    g.items.push(o);
  }
  return groups;
}

// Серии с разными единицами — отдельные панели: у каждой панели одна ось Y.
// Работа регулятора (demand) — полосы на первой панели, не линия.
export function buildPanels(series) {
  const lines = series.filter((s) => !isDemandKey(s.key));
  const bands = series.filter((s) => isDemandKey(s.key));
  const panels = [];
  lines.forEach((s, i) => {
    const unit = s.unit || '';
    let p = panels.find((x) => x.unit === unit);
    if (!p) panels.push(p = { unit, series: [] });
    p.series.push({ ...s, colorIndex: i % MAX_SERIES });
  });
  if (!panels.length) panels.push({ unit: '', series: [] });
  return { panels, bands: demandBands(bands) };
}

// [[ts, 1|-1|0]] → [{ from, to, kind: 'heat' | 'cool' }]
export function demandBands(series) {
  const out = [];
  for (const s of series) {
    const pts = s.points || [];
    for (let i = 0; i < pts.length;) {
      const v = Math.sign(Math.round(pts[i][1] || 0));
      let j = i;
      while (j + 1 < pts.length && Math.sign(Math.round(pts[j + 1][1] || 0)) === v) j++;
      if (v) out.push({ from: pts[i][0], to: j + 1 < pts.length ? pts[j + 1][0] : pts[j][0] + 60, kind: v > 0 ? 'heat' : 'cool' });
      i = j + 1;
    }
  }
  return out;
}

export function niceTicks(min, max, count = 5) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { lo: 0, hi: 1, ticks: [0, 0.5, 1] };
  if (min === max) {
    const d = Math.abs(min) * 0.1 || 1;
    min -= d;
    max += d;
  }
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => x >= raw) || raw;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { lo, hi, ticks };
}

const pad = (n) => String(n).padStart(2, '0');
const msk = (t) => new Date(t * 1000 + TZ_MS);

export function timeTicks(from, to, maxTicks = 8) {
  const span = to - from;
  const steps = [600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400, 7 * 86400, 14 * 86400, 30 * 86400, 61 * 86400];
  const step = steps.find((s) => span / s <= maxTicks) || 91 * 86400;
  const tz = TZ_MS / 1000;
  const ticks = [];
  for (let t = Math.ceil((from + tz) / step) * step - tz; t <= to; t += step) {
    const d = msk(t);
    ticks.push({ t, label: step < 86400 ? `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}` });
  }
  return ticks;
}

export function formatTime(t) {
  const d = msk(t);
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function formatValue(v, unit = '') {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const n = Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
  return `${String(n).replace('.', ',')}${unit ? ` ${unit}` : ''}`;
}

// Значение ближайшей точки к t (для подсказки при наведении)
export function nearest(points, t) {
  if (!points?.length) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] < t) lo = mid;
    else hi = mid;
  }
  return Math.abs(points[lo][0] - t) <= Math.abs(points[hi][0] - t) ? points[lo] : points[hi];
}

// Строка журнала: «Уведомление · Кухня: Протечка — ON (есть протечка)»
export function describeEvent(e) {
  const value = { ON: 'сработало', OFF: 'сброшено', up: 'подключён', down: 'нет связи' }[e.value] || e.value || '';
  const parts = [e.title, value].filter(Boolean).join(' — ');
  const extra = [e.text, SOURCE_TEXT[e.source] && e.type === 'command' ? SOURCE_TEXT[e.source] : null].filter(Boolean).join(', ');
  return extra ? `${parts} (${extra})` : parts;
}

// Период → { from, to } в секундах; custom: { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' } (московские сутки)
export function rangeOf(period, custom = null, nowMs = Date.now()) {
  const to = Math.floor(nowMs / 1000);
  if (period === 'custom' && custom?.from && custom?.to) {
    const f = Date.parse(`${custom.from}T00:00:00+03:00`) / 1000;
    const t = Date.parse(`${custom.to}T23:59:59+03:00`) / 1000;
    if (Number.isFinite(f) && Number.isFinite(t) && f < t) return { from: f, to: Math.min(t, to) };
  }
  const p = PERIODS.find((x) => x.key === period) || PERIODS[0];
  return { from: to - p.sec, to };
}

// Форма правила → то, что уходит серверу (post statisticsConfig, action 'param')
export function ruleToServer(room, item, form) {
  const out = {
    room, item, enabled: form.enabled !== false, mode: form.mode === 'interval' ? 'interval' : 'change',
    threshold: Math.max(0, Number(form.threshold) || 0),
    heartbeatMin: Math.max(0, Math.round(Number(form.heartbeatMin) || 0)),
    intervalMin: Math.max(1, Math.round(Number(form.intervalMin) || 5)),
    agg: AGGS.some((a) => a.value === form.agg) ? form.agg : 'avg',
    condition: form.condition || null,
  };
  if (form.request) out.request = form.request;
  if (form.title) out.title = String(form.title).trim().slice(0, 100);
  return out;
}
